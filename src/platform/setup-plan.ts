// The setup plan (Firmkit company files: plans/setup-plan.md): for each
// company at most SETUP_MAX items from one fixed menu (SETUP_MENU), in
// priority order, each with a line on why it matters for this business.
// The founder's AI chooses the items; our code says what is done, from real
// data, never the AI: done, started (Stripe's form begun, Meta reviewing),
// open, or later (the founder clicked it away: "Not for us").
//
// With no plan of its own a company has the default of its business type
// (businessFit's, business_fit; else "other"): site and form, then 3 to 5 of
// what the type needs (defaultPlan), its socials with the channels that are
// obvious for the type (social-channels.ts DEFAULT_CHANNELS).
//
// What marks an item done comes from three places, read for many companies
// at once (readSetupFacts):
// - the founder's milestones (founder-step.ts, kept per company every hour
//   and after each step): a form sent, a first real payment (test ones and
//   Stripe "ready" are begun), a post out, 10 visitors, daily ideas on,
//   Always allow seen;
// - what is true now in D1: the apps live (company_app), the own domain and
//   its email, the phone number, the WhatsApp sender, Google Business
//   Profile, an ad campaign, Confirm in the chat, the social accounts
//   usable in it now (its own and its people's personal ones: per channel,
//   social-channels.ts), a live payment kept (not refunded, no dispute lost);
// - the company's own object (setupFacts, optional: one call per
//   company): a privacy statement, the site installable on a phone, a
//   newsletter send, how its live apps do (server errors visitors got, scheduled
//   jobs that failed, in the last days).
// Done means it works, not that it is there: a website is an app live that
// is more than a redirect, a domain serves a live app, a number has a live
// app behind it and isn't paused, an ad campaign ran.
// The apps the add-* skills make go by the name the skill gives them
// (APP_ITEMS): the booking page is "book", the call room "meet".
//
// Pure but for the readers at the bottom: the checks use it as it is.
import { notEvalCompany, notEvalUser } from "./evals";
import { typeById, OTHER_TYPE } from "./business-fit";
import { aiStepOf, keptMilestones, type AiStep, type Milestones, type StepId } from "./founder-step";
import { noStripeIn } from "../capabilities/payments/no-stripe";
import type { ObjectSetupFacts } from "./source-funnel";
import { companyDo } from "./company-region";
import { recordPlan } from "./setup-measure";
import type { Env } from "./types";
import type { ContextSource } from "./company-context";
import { accountOf, channelsChange, channelsShown, DEFAULT_CHANNELS, defaultChannelsShown, storedChannels, type AccountRow, type ChannelAccount, type ChannelChoice } from "./social-channels";
import { USABLE_SCOPES } from "../capabilities/social/personal";

/** Items in one plan, at most */
export const SETUP_MAX = 8;
/** An item's why, at most (one line) */
export const WHY_MAX = 120;

export interface MenuItem {
  /** The founder's words: the dashboard's row */
  label: string;
  /** The skill with the recipe (readSkill); none: a setting of theirs */
  skill: string | null;
  /** What marks it done, as our code checks it */
  done: string;
  /** What the founder's yes to it asks their AI, when "set up" isn't it */
  yes?: string;
}

/** The menu: what the skills and tools set up. The order is the menu's, not a plan's */
export const SETUP_MENU = {
  site: { label: "Website live", skill: "start-my-business", done: "an app live that is more than a redirect (not one of the add-* apps)" },
  form: { label: "Sign-up form works", skill: "start-my-business", done: "a form sent (a test or a visitor)" },
  domain: { label: "Own domain", skill: "start-my-business", done: "the domain active and serving a live app" },
  email: { label: "Email on your domain", skill: "start-my-business", done: "the domain verified for email" },
  payments: { label: "Take payments", skill: "launch", done: "a first real payment (live mode); checkout live is begun" },
  orders: { label: "Orders without Stripe", skill: "launch", done: "orders live (local-orders.md)" },
  phone: { label: "Phone number", skill: "add-phone", done: "a number active, not paused, with a live app answering it" },
  whatsapp: { label: "WhatsApp", skill: "add-phone", done: "the WhatsApp sender online (ONLINE, ONLINE:UPDATING)" },
  booking: { label: "Booking page", skill: "add-booking", done: "the booking app (book) live" },
  meetings: { label: "Video calls", skill: "add-meetings", done: "the call room (meet) live" },
  support: { label: "Help page", skill: "add-support", done: "the help app (support) live" },
  bookkeeping: { label: "Bookkeeping", skill: "bookkeeping", done: "the books app (books) live" },
  "client-work": { label: "Client portal", skill: "client-work", done: "the proposals app (proposals) live" },
  "mobile-app": { label: "App on customers' phones", skill: "mobile-app", done: "a live app installable (a web manifest)" },
  "google-business": { label: "Google Business Profile", skill: "grow", done: "a profile connected" },
  socials: { label: "Social account and first post", skill: "grow", done: "each channel chosen has the account it needs, working (none chosen: one working account), and a post out" },
  messages: { label: "First 10 visitors", skill: "grow", done: "10 visitors or a sign-up" },
  ads: { label: "Ads", skill: "run-ads", done: "a campaign that ran (active, or spent)" },
  "first-customer": {
    label: "First paying customer",
    skill: "grow",
    done: "a live payment kept (not refunded, no dispute lost); messages sent or the pipeline app live is begun",
    yes: "help me win my first paying customer, the way the grow skill says (Outreach): find a few businesses or people my offer fits and draft a message to each. I send them myself"
  },
  newsletter: { label: "Newsletter", skill: "grow", done: "a newsletter send approved" },
  "daily-ideas": { label: "Daily ideas", skill: "setup-routines", done: "the daily ideas on (and not turned off)" },
  privacy: { label: "Privacy statement", skill: "compliance-pack", done: "a privacy statement saved or live" },
  fix: {
    label: "Fix errors in your site and apps",
    skill: null,
    done: "in the last 7 days a live app was visited, no visitor got a server error, and no scheduled job's last run failed",
    yes: "find what fails in my live site and apps (getAnalytics, appLogs), fix it on the preview, test it, and ask me before it goes live"
  },
  voice: { label: "Voice from your phone", skill: null, done: "Always allow seen and Confirm in the chat on" }
} as const satisfies Record<string, MenuItem>;
export type SetupItemId = keyof typeof SETUP_MENU;
const menu = (item: SetupItemId): MenuItem => SETUP_MENU[item];
export const SETUP_ITEM_IDS = Object.keys(SETUP_MENU) as SetupItemId[];
export const isSetupItem = (v: unknown): v is SetupItemId => typeof v === "string" && Object.hasOwn(SETUP_MENU, v);

/** The apps the skills make, by the name they give them */
export const APP_ITEMS: Partial<Record<SetupItemId, string>> = { booking: "book", meetings: "meet", support: "support", bookkeeping: "books", "client-work": "proposals" };
/** The add-* skills' apps: not the website */
const ITEM_APPS = new Set<string>([...Object.values(APP_ITEMS), "phone"]);

export type ItemState = "done" | "started" | "open" | "later";

/** One item of a plan: the menu's id and why it matters here */
export interface PlanItem {
  item: SetupItemId;
  why?: string | null;
  /** socials only: whose account each channel needs (social-channels.ts) */
  channels?: ChannelChoice[];
  /** The channels are its type's default, not chosen for it (never stored): defaultChannelsShown */
  byType?: true;
}

export interface SetupFacts {
  /** The founder's own milestones and this company's (founder-step.ts) */
  m: Milestones;
  /** Its apps live now (company_app live 1; turned off ones aren't there) */
  apps: string[];
  /** One live only as a redirect (company_app live 2: openpolsia.json "redirect") */
  redirect: boolean;
  /** An own domain: serving a live app; active, but what it serves isn't
   *  live (a placeholder); lapsed; added and waiting (DNS, the certificate) */
  domain: "serving" | "idle" | "lapsed" | "waiting" | null;
  /** Email on a domain of its own: verified, or added and waiting (a failed one: none) */
  email: "verified" | "waiting" | null;
  /** A number of its own: answered by a live app; paused (the wallet, the
   *  plan, support) or about to be released; nothing answers it */
  phone: "works" | "paused" | "idle" | null;
  /** The WhatsApp sender's status, upper case (whatsapp.ts), null: none */
  whatsapp: string | null;
  /** A Google Business Profile connected */
  gbp: boolean;
  /** The social accounts usable in it now, per channel (gbp is above) */
  social: ChannelAccount[];
  /** An ad campaign that ran (active, or spent), or one made that didn't */
  ads: "ran" | "made" | null;
  /** Live payments: one kept (captured, not all of it refunded or lost in a
   *  dispute); or there were, and none was kept. Not the milestone "paid":
   *  that one stays when the money went back */
  sale: "kept" | "returned" | null;
  /** "Confirm in the chat" on now */
  confirmOn: boolean;
  /** They turned the daily ideas off: later, not open */
  ideasStopped: boolean;
  /** The founder signed up where Stripe takes no businesses: orders, not payments */
  noStripe: boolean;
  /** The company's own object (null: not asked, or not read in time) */
  object: ObjectSetupFacts | null;
}

export const noFacts = (): SetupFacts => ({ m: {}, apps: [], redirect: false, domain: null, email: null, phone: null, whatsapp: null, gbp: false, social: [], ads: null, sale: null, confirmOn: false, ideasStopped: false, noStripe: false, object: null });

/** A sender that works (whatsapp.ts READY), and one that is gone */
const WHATSAPP_READY = new Set(["ONLINE", "ONLINE:UPDATING"]);
const WHATSAPP_GONE = new Set(["CLOSED"]);
/** The add-* skills' apps: not the website */

/** Where an item stands in a company, and a few words when it is begun;
 *  socials with channels chosen (p): each channel's line too */
export function itemState(item: SetupItemId, f: SetupFacts, p?: PlanItem): { state: Exclude<ItemState, "later">; note?: string; channels?: string[]; later?: string[] } {
  const m = f.m;
  const done = (yes: unknown, begun?: unknown, note?: string) => (yes ? { state: "done" as const } : begun ? { state: "started" as const, ...(note ? { note } : {}) } : { state: "open" as const });
  const app = APP_ITEMS[item];
  if (app) return done(f.apps.includes(app));
  switch (item) {
    case "site":
      return done(f.apps.some((a) => !ITEM_APPS.has(a)), f.redirect, "only a redirect");
    case "form":
      return done(m.form);
    case "domain":
      return done(f.domain === "serving", f.domain && f.domain !== "serving", f.domain === "idle" ? "serves no live page" : f.domain === "lapsed" ? "lapsed" : "waiting for DNS");
    case "email":
      return done(f.email === "verified", f.email === "waiting", "waiting for DNS");
    case "payments":
      // Real money only: a test payment, or Stripe "ready" (the account's own Stripe), isn't done
      return done(m.paid, m.payForm || m.payReady || m.offerTest || m.offer, m.offer ? "no real payment yet" : m.payReady ? "nothing to buy yet" : m.payForm ? (m.payDone ? "Stripe checks the details" : "Stripe's form begun") : "in test mode");
    case "orders":
      return done(m.order);
    case "phone":
      return done(f.phone === "works", !!f.phone, f.phone === "paused" ? "paused" : "nothing answers it");
    case "whatsapp":
      if (!f.whatsapp || WHATSAPP_GONE.has(f.whatsapp)) return { state: "open" };
      return done(WHATSAPP_READY.has(f.whatsapp), true, f.whatsapp === "FAILED" ? "failed" : f.whatsapp === "SIGNUP" ? "Meta's popup not finished" : f.whatsapp === "OFFLINE" ? "offline at Meta" : "Meta reviews it");
    case "google-business":
      return done(f.gbp);
    case "socials": {
      // From the accounts usable now, never the milestone: a personal one
      // counts only where the plan's choice takes it; a broken one never
      const working = f.social.some((a) => !a.broken);
      const chosen = p?.channels?.filter((c) => c.need !== "no") ?? [];
      const any = done(working && m.posted, working || f.social.length || m.socialOpened, working ? "no post out yet" : f.social.length ? "login expired" : "link opened");
      if (!chosen.length) return any;
      if (p!.byType) {
        const d = defaultChannelsShown(p!.channels!, f.social, m.posted);
        // None that counts: as with no channels, any working account; the type's are later steps
        if (!d.counts) return { ...any, channels: working ? d.lines : [ANY_ACCOUNT, ...d.lines], later: d.later };
        if (d.done) return { ...(m.posted ? { state: "done" as const } : { state: "started" as const, note: "no post out yet" }), channels: d.lines, later: d.later };
        return { ...(working || m.socialOpened ? { state: "started" as const, note: CHANNELS_TODO } : { state: "open" as const }), channels: d.lines, later: d.later };
      }
      const c = channelsShown(p!.channels!, f.social);
      // Only channels not open to everyone here yet are left: post from the ones that work, else wait
      if (c.waits && !(c.some && !m.posted)) return { state: c.some ? "started" : "open", note: "not open to connect yet", channels: c.lines };
      if (c.done || c.waits) return m.posted ? { state: "done", channels: c.lines } : { state: "started", note: "no post out yet", channels: c.lines };
      return c.some || m.socialOpened ? { state: "started", note: CHANNELS_TODO, channels: c.lines } : { state: "open", channels: c.lines };
    }
    case "messages":
      return done(m.firstTen, m.dms, "messages sent");
    case "ads":
      return done(f.ads === "ran", f.ads === "made", "not running yet");
    case "first-customer":
      // Money, never what was said: outreach goes from the founder's own mailbox, where nothing here sees it
      if (f.sale === "kept") return { state: "done" };
      if (f.sale === "returned") return { state: "started", note: "the payment went back" };
      // (orders without Stripe are paid outside: nothing here says whether one was)
      if (f.noStripe) return { state: "open", note: "can't be seen here without Stripe" };
      return done(false, m.dms || f.apps.includes("pipeline"), "no payment yet");
    case "fix": {
      const h = f.object?.health;
      // No live app, or its errors couldn't be read: neither fine nor broken
      if (!h) return { state: "open", note: "not known: no live app, or its errors weren't read" };
      if (h === "quiet") return { state: "open", note: "no visits this week to judge by" };
      return done(h === "ok", true, h === "errors" ? "visitors got server errors this week" : h === "jobs" ? "a scheduled job failed" : "new version live, watching for errors");
    }
    case "newsletter":
      return done(f.object?.newsletter === "sent", f.object?.newsletter === "made", "waiting for approval");
    case "daily-ideas":
      return done(m.ideasOn && !f.ideasStopped, m.ideasTried && !f.ideasStopped, "tried once");
    case "privacy":
      return done(f.object?.privacy);
    case "mobile-app":
      return done(f.object?.installable);
    case "voice":
      return done(m.allowSeen && f.confirmOn, m.allowSeen || m.allowSaid || f.confirmOn, m.allowSeen || m.allowSaid ? "Confirm in the chat off" : "Always allow not seen");
  }
  return { state: "open" };
}

/** socials begun, a chosen channel not there yet: its lines say what (PlanRow.channels) */
export const CHANNELS_TODO = "a channel still to do";
/** ... or the ones left aren't open to everyone here yet: their lines say so */
const CHANNELS_WAIT = "not open to connect yet";
/** The first line of a type's default channels while none of them counts */
export const ANY_ACCOUNT = "Any account that works counts until the company's own is here.";
/** A row's note, unless its channels' lines say it */
export const shownNote = (r: { note?: string }): string | undefined => (r.note === CHANNELS_TODO || r.note === CHANNELS_WAIT ? undefined : r.note);
/** Only channels that can't be connected here yet are left: nothing to set up now */
export const channelsWait = (r: { item: SetupItemId; note?: string }): boolean => r.item === "socials" && r.note === CHANNELS_WAIT;

/** What a business type's covers and gaps (business-fit.ts) need from the menu, in its order */
const FROM_FIT: Record<string, SetupItemId> = {
  // covered
  booking: "booking",
  posting: "socials",
  newsletter: "newsletter",
  downloads: "payments",
  invoices: "payments",
  metered: "payments",
  // gaps the menu has since
  "google-business": "google-business",
  phone: "phone",
  "social-networks": "socials",
  ads: "ads",
  "video-room": "meetings",
  accounting: "bookkeeping",
  reservations: "booking",
  "review-links": "client-work",
  "client-report": "client-work",
  "app-stores": "mobile-app",
  "data-rules": "privacy"
};
/** After the type's own, up to the default's least */
// (not daily-ideas: the founder's, one switch for all their companies)
const FILL: readonly SetupItemId[] = ["domain", "messages", "payments", "socials", "email"];
/** The type's own items in a default, at most and at least */
const TYPE_MOST = 5;
const TYPE_LEAST = 3;

/** The plan of a company that has none of its own: site and form, then
 *  3 to 5 of what its type needs (its covers, then its gaps the menu has),
 *  topped up from FILL; its socials with the type's channels, where they
 *  are obvious (an AI's plan has its own). Payments become orders where Stripe takes no
 *  businesses. typeId: businessFit's, null or unknown: "other" */
export function defaultPlan(typeId: string | null | undefined, o: { noStripe?: boolean } = {}): PlanItem[] {
  const type = typeId && typeId !== OTHER_TYPE ? typeById(typeId) : undefined;
  const own: SetupItemId[] = [];
  const add = (i: SetupItemId | undefined) => {
    const item = i === "payments" && o.noStripe ? "orders" : i;
    if (item && item !== "site" && item !== "form" && !own.includes(item) && own.length < TYPE_MOST) own.push(item);
  };
  for (const id of [...(type?.covers ?? []), ...(type?.gaps ?? [])]) add(FROM_FIT[id]);
  for (const id of FILL) if (own.length < TYPE_LEAST || (!type && own.length < TYPE_MOST - 1)) add(id);
  const channels = type && DEFAULT_CHANNELS[type.id];
  return (["site", "form", ...own] as SetupItemId[]).map((item) => (item === "socials" && channels ? { item, channels: channels.map((c) => ({ ...c })), byType: true as const } : { item }));
}

/** An item as shown: its plan line, where it stands */
export interface PlanRow extends PlanItem {
  state: ItemState;
  note?: string;
  /** socials with channels chosen: one line each, the ones to do first (social-channels.ts channelLine) */
  channelLines?: string[];
  /** Those of them that are for later (a type's default channels) */
  laterLines?: string[];
}

/** The plan with where each item stands; hidden: "Not for us" (item -> when), later */
export function planRows(items: readonly PlanItem[], f: SetupFacts, hidden: Readonly<Record<string, string>> = {}): PlanRow[] {
  return items.map((p) => {
    const { channels: lines, later, ...s } = itemState(p.item, f, p);
    // Done counts over a click: what is there is there
    if (s.state !== "done" && Object.hasOwn(hidden, p.item)) return { ...p, state: "later" as const };
    // Every channel not for us: the item too
    if (p.item === "socials" && p.channels?.length && p.channels.every((c) => c.need === "no") && s.state !== "done") return { ...p, state: "later" as const };
    // Daily ideas turned off: their no
    if (p.item === "daily-ideas" && s.state !== "done" && f.ideasStopped) return { ...p, state: "later" as const };
    return { ...p, ...s, ...(lines ? { channelLines: lines } : {}), ...(later?.length ? { laterLines: later } : {}) };
  });
}

const MARK: Record<ItemState, string> = { done: "✓", started: "…", open: "○", later: "–" };
/** One line of at most max characters (whole ones: an emoji isn't cut in half); not a string: "" */
const oneLine = (v: unknown, max: number): string => (typeof v === "string" ? Array.from(v.replace(/[\u0000-\u001f\u007f\u2028\u2029\s]+/g, " ").trim()).slice(0, max).join("").trim() : "");

/** The channels' lines in one: each ends its sentence ("YouTube ✓ personal. TikTok: ...") */
const chLine = (lines: readonly string[]): string => lines.map((l, i) => (i < lines.length - 1 && !l.endsWith(".") ? `${l}.` : l)).join(" ");

/** The whole plan in one line, under about 250 tokens: "✓ domain · … whatsapp: Meta reviews it · ○ booking: customers book by phone" */
export function planLine(rows: readonly PlanRow[]): string {
  return rows
    .map((r) => {
      // socials with channels: each channel's line in place of the why (done: the same)
      const ch = r.state !== "later" && r.channelLines?.length ? chLine(r.channelLines) : "";
      const why = ch ? (shownNote(r) ? `${shownNote(r)}. ${ch}` : ch) : r.state === "later" ? "not for us" : r.state === "started" ? r.note : r.state === "open" ? (r.note ?? oneLine(r.why, WHY_MAX)) : "";
      return `${MARK[r.state]} ${r.item}${why ? `: ${why}` : ""}`;
    })
    .join(" · ");
}

/** The plan in short, marks and items only (no why: that is the team's
 *  text; the server instructions carry this one) */
export const planMarks = (rows: readonly PlanRow[]): string => rows.map((r) => `${MARK[r.state]} ${r.item}`).join(" · ");

/** The first item still open (not started, done or later), or null */
export const firstOpen = (rows: readonly PlanRow[]): PlanRow | null => rows.find((r) => r.state === "open") ?? null;

/** The setup plan for the AI, in the server instructions (mcp.ts):
 *  what it is and who writes it. /mcp/latest only (unreleased.ts
 *  UNRELEASED_INSTRUCTIONS) until the stores' verdicts */
/** The menu as the instructions name it; an edition without posts and ads
 *  (the directory: mcp.ts withoutPosts) names it without those items */
export const SETUP_MENU_TEXT = `The menu: ${SETUP_ITEM_IDS.join(", ")}`;
/** Items an edition without posts and ads doesn't name */
export const POSTS_ITEMS: readonly SetupItemId[] = ["socials", "whatsapp", "ads"];
export const SETUP_MENU_TEXT_NO_POSTS = `The menu: ${SETUP_ITEM_IDS.filter((i) => !POSTS_ITEMS.includes(i)).join(", ")}`;

/** Socials per channel (social-channels.ts), in SETUP_PLAN_LINE; an edition without posts leaves it out (mcp.ts IN_PASSING) */
export const SETUP_SOCIALS_TEXT = ` For socials give channels, each with need and why: personal (the founder's own account is fine), company-later (personal counts for now; the company's own once there are customers or ads), company (only the company's own counts, e.g. a salon's Instagram, a Facebook Page) or no; setupPlan then says per channel what is connected and the next step. Accounts are never made for the founder: walk them through it.`;
export const SETUP_PLAN_LINE = `Setup plan: each company has one, up to ${SETUP_MAX} items of a fixed menu in priority order, each with a line on why it matters for this business. whoami and companyOverview have it as setupPlan (✓ done, … begun, ○ open, – later: the founder said not for us), as does an answer that just finished an item. Done is read from the company's data: never say an item is done because you think so. Write it with updateCompany setup (the whole list, the most important first) at the end of the interview, once you know the business, and again when you learn more (the weekly review, grow, or when the founder asks); a scheduled run may too (source routine). Leave out what the company has elsewhere (a phone or email it already uses) or doesn't need; [] only for a holding or an internal tool; null brings back its type's default. ${SETUP_MENU_TEXT} (payments: by Stripe; orders: only where Stripe takes no businesses, never both; first-customer: outreach, done at a first live Stripe payment kept, so after payments and not without Stripe; fix: server errors visitors got and scheduled jobs that failed; anything else broken you fix now, it is no item).${SETUP_SOCIALS_TEXT} nextStep stays the one step to offer.`;

// ---------- Stored (migration 0208): on the company's row ----------

/** A company's plan: its own (by the AI) or its type's default, with what the founder clicked away */
export interface CompanyPlan {
  items: PlanItem[];
  by: "ai" | "default";
  /** Who wrote the AI's last: founder, teammate or routine (company-context.ts ContextSource) */
  source: string | null;
  at: string | null;
  /** "Not for us": item -> when */
  hidden: Record<string, string>;
}

/** A query on the columns before migration 0208 is applied */
export const planMissing = (e: unknown): boolean => /no such column:? (\w+\.)?setup_/i.test(String((e as Error)?.message ?? e));
const NO_COMPANY = "No such company: nothing was saved.";
const NOT_ON = "The setup plan isn't on yet (a database change still has to be applied): nothing was saved.";

/** A new plan as the AI sends it (updateCompany setup): up to SETUP_MAX
 *  items from the menu, each once, an id or {item, why}; [] no plan (a
 *  holding, an internal tool); null: back to the default. Anything else is
 *  refused with what the menu has. */
export function planChange(v: unknown): { items: PlanItem[] | null } | { error: string } {
  if (v === null) return { items: null };
  if (!Array.isArray(v)) return { error: `setup: a list of up to ${SETUP_MAX} items in priority order ([]: no plan, for a holding or an internal tool; null: back to the default)` };
  if (v.length > SETUP_MAX) return { error: `setup: at most ${SETUP_MAX} items, the most important first` };
  const items: PlanItem[] = [];
  for (const x of v) {
    const item = typeof x === "string" ? x : x && typeof x === "object" ? (x as { item?: unknown }).item : undefined;
    if (!isSetupItem(item)) return { error: `setup: ${(JSON.stringify(typeof item === "string" ? item.slice(0, 40) : item ?? null) ?? "null").slice(0, 60)} isn't on the menu. The menu: ${SETUP_ITEM_IDS.join(", ")}` };
    if (items.some((p) => p.item === item)) return { error: `setup: ${item} twice` };
    const why = typeof x === "object" && x ? oneLine((x as { why?: unknown }).why, WHY_MAX) : "";
    // socials: whose account each channel needs (social-channels.ts)
    const raw = typeof x === "object" && x ? (x as { channels?: unknown }).channels : undefined;
    let channels: ChannelChoice[] | undefined;
    if (raw !== undefined && raw !== null) {
      if (item !== "socials") return { error: `setup: channels only on socials, not ${item}` };
      const ch = channelsChange(raw, oneLine);
      if ("error" in ch) return ch;
      if (ch.channels.length) channels = ch.channels;
    }
    // (socials is whose account per channel: the eval saw a shop's plan without them)
    if (item === "socials" && !channels) return { error: SOCIALS_NEED_CHANNELS };
    items.push({ item, ...(why ? { why } : {}), ...(channels ? { channels } : {}) });
  }
  // (one way to take money: the eval saw both in a bakery's and a shop's plan)
  if (items.some((p) => p.item === "payments") && items.some((p) => p.item === "orders")) return { error: "setup: payments or orders, not both. payments: by Stripe; orders: only where Stripe takes no businesses" };
  return { items };
}

/** socials without its channels: refused (a stored one without them still reads, as one working account) */
export const SOCIALS_NEED_CHANNELS = 'setup: socials needs its channels: {item: "socials", why, channels: [{channel, need, why}]}, need: personal, company-later, company or no (e.g. a salon\'s instagram: company; a SaaS founder\'s x: personal)';

/** A stored plan, as far as it is still the menu's (an item since removed is
 *  left out; none left: the default); [] no plan; null: none */
function storedItems(json: string | null | undefined): PlanItem[] | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json);
    if (!Array.isArray(v)) return null;
    if (!v.length) return [];
    const items = v.filter((x) => x && isSetupItem(x.item)).slice(0, SETUP_MAX).map((x) => {
        const why = oneLine(x.why, WHY_MAX);
        const channels = x.item === "socials" ? storedChannels(x.channels, oneLine) : undefined;
        return { item: x.item as SetupItemId, ...(why ? { why } : {}), ...(channels ? { channels } : {}) };
      });
    return items.length ? items : null;
  } catch {
    return null;
  }
}
function storedHidden(json: string | null | undefined): Record<string, string> {
  try {
    const v = json ? JSON.parse(json) : null;
    return v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([k, at]) => isSetupItem(k) && typeof at === "string")) as Record<string, string> : {};
  } catch {
    return {};
  }
}

/** Save the AI's plan over the whole list (checked again: planChange; null: the default again) */
export async function savePlan(db: D1Database, companyId: string, plan: unknown, source: ContextSource, now = Date.now()): Promise<{ ok: true } | { error: string }> {
  const ch = planChange(plan);
  if ("error" in ch) return ch;
  const items = ch.items;
  try {
    const r = await db
      .prepare(`UPDATE "company" SET setup_plan = ?, setup_source = ?, setup_at = ? WHERE id = ?`)
      .bind(items ? JSON.stringify(items) : null, items ? source : null, items ? new Date(now).toISOString() : null, companyId)
      .run();
    if (!r.meta?.changes) return { error: NO_COMPANY };
  } catch (e) {
    if (planMissing(e)) return { error: NOT_ON };
    throw e;
  }
  // What came in, left and came back (setup-measure.ts; never throws)
  await recordPlan(db, companyId, source, now);
  return { ok: true };
}

/** "Not for us" on the dashboard (hide), or undone: one item, the others as they are */
export async function hideItem(db: D1Database, companyId: string, item: string, hide: boolean, now = Date.now()): Promise<{ ok: true } | { error: string }> {
  if (!isSetupItem(item)) return { error: "Not an item of the menu." };
  // (the menu's ids are lowercase letters and hyphens: safe as a JSON path, quoted)
  const path = `$."${item}"`;
  // (a value that isn't a JSON object, as storedHidden reads it: none)
  const was = `CASE WHEN json_valid(setup_hidden) AND json_type(setup_hidden) = 'object' THEN setup_hidden ELSE '{}' END`;
  try {
    const r = await db
      .prepare(hide ? `UPDATE "company" SET setup_hidden = json_set(${was}, ?, ?) WHERE id = ?` : `UPDATE "company" SET setup_hidden = NULLIF(json_remove(${was}, ?), '{}') WHERE id = ?`)
      .bind(...(hide ? [path, new Date(now).toISOString(), companyId] : [path, companyId]))
      .run();
    if (!r.meta?.changes) return { error: NO_COMPANY };
    return { ok: true };
  } catch (e) {
    if (planMissing(e)) return { error: NOT_ON };
    throw e;
  }
}

/** Each company's plan: its own, else its type's default (business_fit;
 *  where its owner signed up from a country Stripe takes no businesses,
 *  orders for payments). Before migration 0208: the defaults. A company
 *  not found isn't in the answer. */
export async function readPlans(db: D1Database, ids: readonly string[]): Promise<Map<string, CompanyPlan>> {
  const out = new Map<string, CompanyPlan>();
  type Row = { id: string; type: string | null; country: string | null; setup_plan?: string | null; setup_source?: string | null; setup_at?: string | null; setup_hidden?: string | null };
  const q = (cols: string, part: readonly string[]) =>
    db
      .prepare(`SELECT c.id, f.type_id AS type, u.country${cols} FROM "company" c LEFT JOIN business_fit f ON f.company_id = c.id LEFT JOIN "user" u ON u.id = c.user_id WHERE c.id IN (SELECT value FROM json_each(?1))`)
      .bind(JSON.stringify(part))
      .all<Row>()
      .then((r) => r.results ?? []);
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    const rows = await q(", c.setup_plan, c.setup_source, c.setup_at, c.setup_hidden", part).catch((e) => (planMissing(e) ? q("", part) : Promise.reject(e)));
    for (const r of rows) {
      const own = storedItems(r.setup_plan);
      out.set(r.id, {
        items: own ?? defaultPlan(r.type, { noStripe: noStripeIn(r.country) }),
        by: own ? "ai" : "default",
        source: own ? (r.setup_source ?? null) : null,
        at: own ? (r.setup_at ?? null) : null,
        hidden: storedHidden(r.setup_hidden)
      });
    }
  }
  return out;
}

/** One company's plan, where each item stands and its line (object: ask
 *  the company's own object too, in waitMs); null: no such company */
export async function planOf(
  env: Pick<Env, "DB"> & Partial<Pick<Env, "COMPANY_DO">>,
  company: { id: string; user_id: string },
  o: { object?: boolean; waitMs?: number; own?: ObjectSetupFacts } = {}
): Promise<(CompanyPlan & { rows: PlanRow[]; line: string; facts: SetupFacts }) | null> {
  const [plans, facts] = await Promise.all([readPlans(env.DB, [company.id]), readSetupFacts(env, [company], o.own ? {} : o)]);
  const plan = plans.get(company.id);
  if (!plan) return null;
  const f = facts.get(company.id) ?? noFacts();
  // (in the company's own object: its facts as read there)
  if (o.own) f.object = o.own;
  const rows = planRows(plan.items, f, plan.hidden);
  return { ...plan, rows, line: planLine(rows), facts: f };
}

// ---------- One source: the next step from the plan (step 6) ----------

/** The steps that stay ahead of the plan (placeOf): before there is a
 *  company or a page live, a card that's needed, Stripe's form half done or
 *  ready without an offer, voice (also "it asks me every time"). Each is
 *  either no item or one begun. The first post on the first day is one too,
 *  when it waits (firstPostWaits: the caller asks). */
export const GUARD_STEPS: readonly StepId[] = ["wait", "invite", "connect", "ask", "company", "live", "card", "payForm", "offer", "voice", "voiceConfirm"];

/** An item that is one of today's steps: that step, with its own button
 *  and words (founder-step.ts STEPS) */
const ITEM_STEP: Partial<Record<SetupItemId, (r: PlanRow) => StepId | null>> = {
  site: () => "live",
  form: () => "form",
  // (channels chosen and one still to do: the item with its channel's line, not today's "connect LinkedIn")
  socials: (r) => (r.note === "no post out yet" ? "post" : r.channelLines?.length && r.channelLines[0] !== ANY_ACCOUNT ? null : "social"),
  payments: (r) => (r.note === "nothing to buy yet" ? "offer" : r.note === "Stripe's form begun" ? "payForm" : "pay"),
  orders: () => "order",
  messages: () => "dms",
  "daily-ideas": () => "ideas",
  voice: (r) => (r.note === "Confirm in the chat off" ? "voiceConfirm" : "voice")
};

/** Begun or open, and now it waits on someone else (DNS, Meta, a network's
 *  review of us, a reviewer, the founder's card, customers, visitors): no
 *  step to offer, the next item is */
const WAITING: Partial<Record<SetupItemId, readonly string[]>> = {
  domain: ["waiting for DNS"],
  email: ["waiting for DNS"],
  whatsapp: ["Meta reviews it", "offline at Meta"],
  ads: ["not running yet"],
  newsletter: ["waiting for approval"],
  messages: ["messages sent"],
  payments: ["no real payment yet", "Stripe checks the details"],
  socials: ["not open to connect yet"],
  "first-customer": ["no payment yet", "can't be seen here without Stripe"],
  fix: ["new version live, watching for errors", "no visits this week to judge by", "not known: no live app, or its errors weren't read"]
};
/** (setup-plan-test: each note here and in ITEM_STEP is one itemState gives) */
export const WAITING_NOTES: readonly string[] = Object.values(WAITING).flat();
/** Read in the company's object: without it, not known */
const OBJECT_ITEMS: readonly SetupItemId[] = ["privacy", "mobile-app", "newsletter", "fix"];

/** dailyIdeas' setupNext, on /mcp/latest (mcp.ts withSetupNext) */
export const SETUP_NEXT_MEANS = "setupNext: each company's first item still open in its setup plan (whoami's setupPlan has the whole plan). An unfinished one: one of today's ideas may be it, when the company is ready for it. When what you read shows the business needs something else, a run may write the plan again (updateCompany setup, the whole list, source routine).";

/** The plan's first item still to do: open or begun, not later, not one
 *  that waits on someone else; objectRead false: none of the object's
 *  items (they read open, not known); skip: one the caller can't offer */
export function planNext(rows: readonly PlanRow[], o: { objectRead?: boolean; skip?: (r: PlanRow) => boolean } = {}): PlanRow | null {
  return (
    rows.find(
      (r) =>
        (r.state === "open" || r.state === "started") &&
        !(r.note && WAITING[r.item]?.includes(r.note)) &&
        !(o.objectRead === false && OBJECT_ITEMS.includes(r.item)) &&
        !o.skip?.(r)
    ) ?? null
  );
}

/** The next step of a plan's item, as the AI gets it (mcp.ts nextStep, in
 *  the shape of aiStepOf): today's step where the item is one, else the
 *  item with its skill */
export function planAiStep(r: PlanRow, o: { origin: string; chatgpt?: boolean }): AiStep | null {
  const id = ITEM_STEP[r.item]?.(r);
  if (id) return aiStepOf(id, o);
  const m = menu(r.item);
  // (socials: the first channel still to do, its line says what and why)
  const ch = r.channelLines?.[0];
  return {
    id: `setup:${r.item}`,
    next: ch ? `${m.label}: ${ch}` : `${m.label}${r.note ? ` (${r.note})` : ""}${r.why ? `: ${r.why}` : ""}`,
    yes: m.yes ?? `set up "${m.label}" from my company's setup plan${m.skill ? `, the way the ${m.skill} skill says` : ""}`
  };
}

/** Each company's next item (planNext), its own plan or its type's default;
 *  next null: nothing left to do (none: it has no setup at all). The
 *  object's facts as readSetupFacts reads them; without them its items are
 *  passed over (not known) */
export async function plansNext(env: Pick<Env, "DB"> & Partial<Pick<Env, "COMPANY_DO">>, companies: readonly Co[], o: { object?: boolean | readonly string[]; waitMs?: number } = {}): Promise<Map<string, { next: PlanRow | null; none: boolean; unknown: SetupItemId[] }>> {
  const out = new Map<string, { next: PlanRow | null; none: boolean; unknown: SetupItemId[] }>();
  if (!companies.length) return out;
  const [plans, facts] = await Promise.all([readPlans(env.DB, companies.map((c) => c.id)), readSetupFacts(env, companies, o)]);
  for (const c of companies) {
    const plan = plans.get(c.id);
    const f = facts.get(c.id) ?? noFacts();
    if (!plan) continue;
    const rows = planRows(plan.items, f, plan.hidden);
    // (the object's items not read: not known, never "nothing left")
    // (fix too when the object was read but not its apps' errors)
    const unknown = rows.filter((r) => (r.state === "open" || r.state === "started") && (f.object ? r.item === "fix" && !f.object.health : OBJECT_ITEMS.includes(r.item))).map((r) => r.item);
    out.set(c.id, { next: planNext(rows, { objectRead: !!f.object }), none: !plan.items.length, unknown });
  }
  return out;
}

/** The plan as the AI gets it (whoami, companyOverview, an answer that
 *  finished an item, /mcp/latest's instructions): one line; no plan ([]):
 *  says so */
export const planShown = (p: { rows: readonly PlanRow[] }): string => planLine(p.rows) || "none: no setup for this company (a holding, an internal tool)";

/** A company's plan by its id, for whoever works on it (the caller checked
 *  that they may), in waitMs (hidden: for the dashboard's undo); or, without companyId, the one the founder
 *  used last if it is theirs. null: none, or not read in time */
export async function planFor(
  env: Pick<Env, "DB"> & Partial<Pick<Env, "COMPANY_DO">>,
  o: { companyId?: string | null; userId?: string; object?: boolean; waitMs?: number; own?: ObjectSetupFacts }
): Promise<{ company: { id: string; slug: string }; line: string; marks: string; rows: PlanRow[]; objectRead: boolean; hidden: Record<string, string> } | null> {
  const read = async () => {
    const id = o.companyId ?? (o.userId ? await env.DB.prepare(`SELECT company_id FROM founder_step WHERE user_id = ?`).bind(o.userId).first<string>("company_id") : null);
    if (!id) return null;
    const co = await env.DB.prepare(`SELECT id, slug, user_id FROM "company" WHERE id = ?${o.companyId ? "" : " AND user_id = ?"}`)
      .bind(...(o.companyId ? [id] : [id, o.userId]))
      .first<{ id: string; slug: string; user_id: string }>();
    if (!co) return null;
    // (the object's own wait inside the whole one: a slow object leaves its items open, the plan still comes)
    const p = await planOf(env, co, { object: o.object, own: o.own, waitMs: o.waitMs ? Math.max(200, o.waitMs - 500) : undefined });
    return p ? { company: { id: co.id, slug: co.slug }, line: planShown(p), marks: planMarks(p.rows) || planShown(p), rows: p.rows, objectRead: !!p.facts.object, hidden: p.hidden } : null;
  };
  return o.waitMs ? inTime(read, o.waitMs) : read().catch((e) => (console.error("setup plan not read", String((e as Error)?.message || e).slice(0, 120)), null));
}

// ---------- Reading the facts ----------

type Co = { id: string; user_id: string };
/** Companies asked of D1 at once */
const CHUNK = 100;

/** The facts of each company (its id and owner), from D1; object: also ask
 *  each company's own object (setupFacts), in parallel, each in waitMs.
 *  A source that fails (a table not there yet) reads as nothing; strict:
 *  any other failure throws instead. */
export async function readSetupFacts(
  env: Pick<Env, "DB"> & Partial<Pick<Env, "COMPANY_DO">>,
  companies: readonly Co[],
  o: { object?: boolean | readonly string[]; waitMs?: number; strict?: boolean } = {}
): Promise<Map<string, SetupFacts>> {
  const out = new Map<string, SetupFacts>(companies.map((c) => [c.id, noFacts()]));
  for (let i = 0; i < companies.length; i += CHUNK) await readChunk(env.DB, companies.slice(i, i + CHUNK), out, !!o.strict);
  if (o.object && env.COMPANY_DO) {
    // object: true, all of them; a list, only those
    const ask = o.object === true ? companies : companies.filter((c) => (o.object as readonly string[]).includes(c.id));
    await Promise.all(
      ask.map(async (c) => {
        const f = await inTime(() => (companyDo({ DB: env.DB, COMPANY_DO: env.COMPANY_DO! }, c.id) as unknown as { setupFacts(): Promise<ObjectSetupFacts> }).setupFacts(), o.waitMs ?? 1500);
        if (f) out.get(c.id)!.object = { privacy: !!f.privacy, installable: !!f.installable, newsletter: f.newsletter ?? null, health: f.health ?? null };
      })
    );
  }
  return out;
}

async function readChunk(db: D1Database, cos: readonly Co[], out: Map<string, SetupFacts>, strict: boolean): Promise<void> {
  const ids = JSON.stringify(cos.map((c) => c.id));
  const users = JSON.stringify([...new Set(cos.map((c) => c.user_id))]);
  const IN = "(SELECT value FROM json_each(?1))";
  const q = <T>(sql: string, bind = ids) =>
    db
      .prepare(sql)
      .bind(bind)
      .all<T>()
      .then((r) => r.results ?? [])
      .catch((e) => {
        // strict (setup-measure.ts): a source that failed isn't "not done"; one not there yet still is
        if (strict && !/no such table/i.test(String((e as Error)?.message ?? e))) throw e;
        console.error("setup facts source failed", String((e as Error)?.message || e).slice(0, 120));
        return [] as T[];
      });
  // (a live app of the company's: company_app live 1, by name)
  const liveApp = (co: string, name: string) => `EXISTS (SELECT 1 FROM company_app a WHERE a.company_id = ${co} AND a.name = ${name} AND a.live = 1)`;
  const [apps, domains, mail, phones, wa, gbp, social, ads, sales, kept, people] = await Promise.all([
    q<{ c: string; name: string; live: number }>(`SELECT company_id AS c, name, live FROM company_app WHERE company_id IN ${IN} AND live IN (1, 2)`),
    q<{ c: string; serving: number; active: number; lapsed: number }>(
      `SELECT d.company_id AS c, MAX(d.active_at IS NOT NULL AND d.lapsed_at IS NULL AND ${liveApp("d.company_id", "COALESCE(d.app_name, 'site')")}) AS serving,
         MAX(d.active_at IS NOT NULL AND d.lapsed_at IS NULL) AS active, MAX(d.lapsed_at IS NOT NULL) AS lapsed
       FROM custom_domain d WHERE d.company_id IN ${IN} AND d.added_by IS NULL AND COALESCE(d.env, 'production') = 'production' GROUP BY 1`
    ),
    q<{ c: string; verified: number }>(`SELECT company_id AS c, MAX(status = 'verified') AS verified FROM mail_domain WHERE company_id IN ${IN} AND status != 'failed' GROUP BY 1`),
    q<{ c: string; works: number; paused: number }>(
      `SELECT n.company_id AS c, MAX(n.release_after IS NULL AND p.status = 'active' AND n.app IS NOT NULL AND ${liveApp("n.company_id", "n.app")}) AS works,
         MAX(n.release_after IS NOT NULL OR p.status = 'suspended') AS paused
       FROM phone_number n LEFT JOIN phone_account p ON p.company_id = n.company_id WHERE n.company_id IN ${IN} AND n.released_at IS NULL GROUP BY 1`
    ),
    q<{ c: string; status: string }>(`SELECT company_id AS c, status FROM whatsapp_sender WHERE company_id IN ${IN}`),
    q<{ c: string }>(`SELECT DISTINCT company_id AS c FROM social_account WHERE company_id IN ${IN} AND network = 'gbp'`),
    // The accounts usable in each now: its own and its people's personal ones (personal.ts); Unipile's are off (none on prod)
    q<AccountRow & { c: string }>(
      `SELECT c.id AS c, s.network, s.company_id AS scope, s.owner_kind, s.last_error, s.expires_at, s.refresh_enc IS NOT NULL AS refresh, s.refresh_expires_at
       FROM "company" c JOIN social_account s ON s.company_id IN ${USABLE_SCOPES("c.id")} WHERE c.id IN ${IN} AND s.network != 'gbp'`
    ),
    q<{ c: string; ran: number }>(`SELECT company_id AS c, MAX(live = 1 OR status = 'active' OR invoiced_micros > 0) AS ran FROM ad_campaign WHERE company_id IN ${IN} GROUP BY 1`),
    // Live payments, also on the founder's shared account; not who paid
    q<{ c: string; kept: number }>(`SELECT company_id AS c, MAX(captured - refunded - disputed_lost > 0) AS kept FROM stripe_charge WHERE company_id IN ${IN} AND mode = 'live' AND captured > 0 GROUP BY 1`),
    q<{ u: string; milestones: string; companies: string | null }>(`SELECT user_id AS u, milestones, companies FROM founder_step WHERE user_id IN ${IN}`, users),
    q<{ u: string; confirm: number; stopped: number; country: string | null }>(
      `SELECT u.id AS u, EXISTS (SELECT 1 FROM confirm_in_chat s WHERE s.user_id = u.id AND s.off_at IS NULL) AS confirm,
         EXISTS (SELECT 1 FROM ideas_state s WHERE s.user_id = u.id AND s.stopped_at IS NOT NULL) AS stopped, u.country
       FROM "user" u WHERE u.id IN ${IN}`,
      users
    )
  ]);
  const at = (c: string) => out.get(c);
  for (const r of apps) if (at(r.c)) r.live === 1 ? at(r.c)!.apps.push(r.name) : (at(r.c)!.redirect = true);
  for (const r of domains) if (at(r.c)) at(r.c)!.domain = r.serving ? "serving" : r.active ? "idle" : r.lapsed ? "lapsed" : "waiting";
  for (const r of mail) if (at(r.c)) at(r.c)!.email = r.verified ? "verified" : "waiting";
  for (const r of phones) if (at(r.c)) at(r.c)!.phone = r.works ? "works" : r.paused ? "paused" : "idle";
  // (a sender with more than one row: the one furthest along)
  for (const r of wa) if (at(r.c)) {
    const st = String(r.status || "").toUpperCase() || "PENDING";
    const was = at(r.c)!.whatsapp;
    const rank = (x: string | null) => (x == null ? -1 : WHATSAPP_READY.has(x) ? 3 : WHATSAPP_GONE.has(x) ? 0 : x === "FAILED" ? 1 : 2);
    if (rank(st) > rank(was)) at(r.c)!.whatsapp = st;
  }
  for (const r of gbp) if (at(r.c)) at(r.c)!.gbp = true;
  const now = Date.now();
  for (const r of social) {
    const a = at(r.c) && accountOf(r, now);
    if (a) at(r.c)!.social.push(a);
  }
  for (const r of ads) if (at(r.c)) at(r.c)!.ads = r.ran ? "ran" : "made";
  for (const r of sales) if (at(r.c)) at(r.c)!.sale = r.kept ? "kept" : "returned";
  const row = new Map(kept.map((k) => [k.u, k]));
  const person = new Map(people.map((p) => [p.u, p]));
  for (const c of cos) {
    const f = at(c.id)!;
    const k = row.get(c.user_id);
    if (k) f.m = keptMilestones(k, c.id) ?? {};
    const p = person.get(c.user_id);
    f.confirmOn = !!p?.confirm;
    f.ideasStopped = !!p?.stopped;
    f.noStripe = noStripeIn(p?.country);
  }
}

/** read's answer, or null when it fails or takes longer than waitMs */
async function inTime<T>(read: () => Promise<T>, waitMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([read().catch(() => null), new Promise<null>((ok) => (timer = setTimeout(() => ok(null), waitMs)))]).finally(() => clearTimeout(timer));
}

// ---------- The report (/admin/setup) ----------

export interface SetupReportRow {
  id: string;
  slug: string;
  name: string;
  owner: string | null;
  type: string;
  /** The AI's plan or the type's default, and who wrote the AI's */
  by: "ai" | "default";
  source: string | null;
  rows: PlanRow[];
}
export interface SetupReport {
  /** Companies used in the last `days` days, the newest use first */
  companies: SetupReportRow[];
  /** Per item: in how many plans, and how many done, started, later */
  items: Record<SetupItemId, { planned: number; done: number; started: number; later: number }>;
  days: number;
  /** The query stopped at its limit: there are more */
  capped: boolean;
}

/** Companies whose own object is asked on the report, at most (the ones used last) */
const REPORT_OBJECTS = 50;

/** Every company used in the last `days` days (not evals, not ours: leaveOut
 *  emails) with its plan (its own, else its type's default) and where each item stands */
export async function setupReport(env: Pick<Env, "DB"> & Partial<Pick<Env, "COMPANY_DO">>, o: { leaveOut?: string[]; days?: number; limit?: number; now?: number } = {}): Promise<SetupReport> {
  const days = o.days ?? 30;
  const since = new Date((o.now ?? Date.now()) - days * 86400_000).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.slug, c.name, c.user_id, u.email AS owner, f.type_id AS type FROM "company" c JOIN "user" u ON u.id = c.user_id LEFT JOIN business_fit f ON f.company_id = c.id
     WHERE COALESCE(c.last_used_at, c.created_at) >= ?1 AND ${notEvalCompany("c.id")} AND ${notEvalUser("c.user_id")} ORDER BY COALESCE(c.last_used_at, c.created_at) DESC LIMIT ?2`
  )
    .bind(since, o.limit ?? 500)
    .all<{ id: string; slug: string; name: string; user_id: string; owner: string | null; type: string | null }>();
  const leaveOut = (o.leaveOut ?? []).map((e) => e.toLowerCase());
  const cos = (results ?? []).filter((c) => !leaveOut.includes(String(c.owner || "").toLowerCase()));
  const facts = await readSetupFacts(env, cos, { object: cos.slice(0, REPORT_OBJECTS).map((c) => c.id) });
  const plans = await readPlans(env.DB, cos.map((c) => c.id));
  const items = Object.fromEntries(SETUP_ITEM_IDS.map((k) => [k, { planned: 0, done: 0, started: 0, later: 0 }])) as SetupReport["items"];
  const companies = cos.map((c) => {
    const f = facts.get(c.id) ?? noFacts();
    const plan = plans.get(c.id);
    const rows = planRows(plan?.items ?? defaultPlan(c.type, { noStripe: f.noStripe }), f, plan?.hidden);
    for (const r of rows) {
      const n = items[r.item];
      n.planned++;
      if (r.state !== "open") n[r.state]++;
    }
    return { id: c.id, slug: c.slug, name: c.name, owner: c.owner, type: c.type || OTHER_TYPE, by: plan?.by ?? "default", source: plan?.source ?? null, rows };
  });
  return { companies, items, days, capped: (results ?? []).length >= (o.limit ?? 500) };
}
