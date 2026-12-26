// The setup plan (Firmkit company files: plans/setup-plan.md): for each
// company at most SETUP_MAX items from one fixed menu (SETUP_MENU), in
// priority order, each with a line on why it matters for this business.
// The founder's AI chooses the items; our code says what is done, from real
// data, never the AI: done, started (Stripe's form begun, Meta reviewing),
// open, or later (the founder clicked it away: "Not for us").
//
// With no plan of its own a company has the default of its business type
// (businessFit's, business_fit; else "other"): site and form, then 3 to 5 of
// what the type needs (defaultPlan).
//
// What marks an item done comes from three places, read for many companies
// at once (readSetupFacts):
// - the founder's milestones (founder-step.ts, kept per company every hour
//   and after each step): a form sent, a first real payment (test ones and
//   Stripe "ready" are begun), a post out, 10 visitors, daily ideas on,
//   Always allow seen;
// - what is true now in D1: the apps live (company_app), the own domain and
//   its email, the phone number, the WhatsApp sender, Google Business
//   Profile, an ad campaign, Confirm in the chat;
// - the company's own object (setupFacts, optional: one call per
//   company): a privacy statement, the site installable on a phone, a
//   newsletter send.
// Done means it works, not that it is there: a website is an app live that
// is more than a redirect, a domain serves a live app, a number has a live
// app behind it and isn't paused, an ad campaign ran.
// The apps the add-* skills make go by the name the skill gives them
// (APP_ITEMS): the booking page is "book", the call room "meet".
//
// Pure but for the readers at the bottom: the checks use it as it is.
import { notEvalCompany, notEvalUser } from "./evals";
import { typeById, OTHER_TYPE } from "./business-fit";
import { keptMilestones, type Milestones } from "./founder-step";
import { noStripeIn } from "../capabilities/payments/no-stripe";
import type { ObjectSetupFacts } from "./source-funnel";
import { companyDo } from "./company-region";
import type { Env } from "./types";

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
  socials: { label: "Social account and first post", skill: "grow", done: "an account connected and a post out" },
  messages: { label: "First 10 visitors", skill: "grow", done: "10 visitors or a sign-up" },
  ads: { label: "Ads", skill: "run-ads", done: "a campaign that ran (active, or spent)" },
  newsletter: { label: "Newsletter", skill: "grow", done: "a newsletter send approved" },
  "daily-ideas": { label: "Daily ideas", skill: "setup-routines", done: "the daily ideas on (and not turned off)" },
  privacy: { label: "Privacy statement", skill: "compliance-pack", done: "a privacy statement saved or live" },
  voice: { label: "Voice from your phone", skill: null, done: "Always allow seen and Confirm in the chat on" }
} as const satisfies Record<string, MenuItem>;
export type SetupItemId = keyof typeof SETUP_MENU;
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
  /** An ad campaign that ran (active, or spent), or one made that didn't */
  ads: "ran" | "made" | null;
  /** "Confirm in the chat" on now */
  confirmOn: boolean;
  /** They turned the daily ideas off: later, not open */
  ideasStopped: boolean;
  /** The founder signed up where Stripe takes no businesses: orders, not payments */
  noStripe: boolean;
  /** The company's own object (null: not asked, or not read in time) */
  object: ObjectSetupFacts | null;
}

export const noFacts = (): SetupFacts => ({ m: {}, apps: [], redirect: false, domain: null, email: null, phone: null, whatsapp: null, gbp: false, ads: null, confirmOn: false, ideasStopped: false, noStripe: false, object: null });

/** A sender that works (whatsapp.ts READY), and one that is gone */
const WHATSAPP_READY = new Set(["ONLINE", "ONLINE:UPDATING"]);
const WHATSAPP_GONE = new Set(["CLOSED"]);
/** The add-* skills' apps: not the website */

/** Where an item stands in a company, and a few words when it is begun */
export function itemState(item: SetupItemId, f: SetupFacts): { state: Exclude<ItemState, "later">; note?: string } {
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
      return done(m.paid, m.payForm || m.payReady || m.offerTest || m.offer, m.offer ? "no real payment yet" : m.payReady ? "nothing to buy yet" : m.payForm ? "Stripe's form begun" : "in test mode");
    case "orders":
      return done(m.order);
    case "phone":
      return done(f.phone === "works", !!f.phone, f.phone === "paused" ? "paused" : "nothing answers it");
    case "whatsapp":
      if (!f.whatsapp || WHATSAPP_GONE.has(f.whatsapp)) return { state: "open" };
      return done(WHATSAPP_READY.has(f.whatsapp), true, f.whatsapp === "FAILED" ? "failed" : f.whatsapp === "SIGNUP" ? "Meta's popup not finished" : f.whatsapp === "OFFLINE" ? "offline at Meta" : "Meta reviews it");
    case "google-business":
      return done(f.gbp);
    case "socials":
      return done(m.social && m.posted, m.social || m.socialOpened, m.social ? "no post out yet" : "link opened");
    case "messages":
      return done(m.firstTen, m.dms, "messages sent");
    case "ads":
      return done(f.ads === "ran", f.ads === "made", "not running yet");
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
 *  topped up from FILL. Payments become orders where Stripe takes no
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
  return (["site", "form", ...own] as SetupItemId[]).map((item) => ({ item }));
}

/** An item as shown: its plan line, where it stands */
export interface PlanRow extends PlanItem {
  state: ItemState;
  note?: string;
}

/** The plan with where each item stands; hidden: "Not for us" (item -> when), later */
export function planRows(items: readonly PlanItem[], f: SetupFacts, hidden: Readonly<Record<string, string>> = {}): PlanRow[] {
  return items.map((p) => {
    const s = itemState(p.item, f);
    // Done counts over a click: what is there is there
    if (s.state !== "done" && Object.hasOwn(hidden, p.item)) return { ...p, state: "later" as const };
    // Daily ideas turned off: their no
    if (p.item === "daily-ideas" && s.state !== "done" && f.ideasStopped) return { ...p, state: "later" as const };
    return { ...p, ...s };
  });
}

const MARK: Record<ItemState, string> = { done: "✓", started: "…", open: "○", later: "–" };
const oneLine = (v: unknown, max: number): string => String(v ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029\s]+/g, " ").trim().slice(0, max);

/** The whole plan in one line, under about 250 tokens: "✓ domain · … whatsapp: Meta reviews it · ○ booking: customers book by phone" */
export function planLine(rows: readonly PlanRow[]): string {
  return rows
    .map((r) => {
      const why = r.state === "later" ? "not for us" : r.state === "started" ? r.note : r.state === "open" ? oneLine(r.why, WHY_MAX) : "";
      return `${MARK[r.state]} ${r.item}${why ? `: ${why}` : ""}`;
    })
    .join(" · ");
}

/** The first item still open (not started, done or later), or null */
export const firstOpen = (rows: readonly PlanRow[]): PlanRow | null => rows.find((r) => r.state === "open") ?? null;

// ---------- Reading the facts ----------

type Co = { id: string; user_id: string };
/** Companies asked of D1 at once */
const CHUNK = 100;

/** The facts of each company (its id and owner), from D1; object: also ask
 *  each company's own object (setupFacts), in parallel, each in waitMs.
 *  A source that fails (a table not there yet) reads as nothing. */
export async function readSetupFacts(
  env: Pick<Env, "DB"> & Partial<Pick<Env, "COMPANY_DO">>,
  companies: readonly Co[],
  o: { object?: boolean | readonly string[]; waitMs?: number } = {}
): Promise<Map<string, SetupFacts>> {
  const out = new Map<string, SetupFacts>(companies.map((c) => [c.id, noFacts()]));
  for (let i = 0; i < companies.length; i += CHUNK) await readChunk(env.DB, companies.slice(i, i + CHUNK), out);
  if (o.object && env.COMPANY_DO) {
    // object: true, all of them; a list, only those
    const ask = o.object === true ? companies : companies.filter((c) => (o.object as readonly string[]).includes(c.id));
    await Promise.all(
      ask.map(async (c) => {
        const f = await inTime(() => (companyDo({ DB: env.DB, COMPANY_DO: env.COMPANY_DO! }, c.id) as unknown as { setupFacts(): Promise<ObjectSetupFacts> }).setupFacts(), o.waitMs ?? 1500);
        if (f) out.get(c.id)!.object = { privacy: !!f.privacy, installable: !!f.installable, newsletter: f.newsletter ?? null };
      })
    );
  }
  return out;
}

async function readChunk(db: D1Database, cos: readonly Co[], out: Map<string, SetupFacts>): Promise<void> {
  const ids = JSON.stringify(cos.map((c) => c.id));
  const users = JSON.stringify([...new Set(cos.map((c) => c.user_id))]);
  const IN = "(SELECT value FROM json_each(?1))";
  const q = <T>(sql: string, bind = ids) =>
    db
      .prepare(sql)
      .bind(bind)
      .all<T>()
      .then((r) => r.results ?? [])
      .catch((e) => (console.error("setup facts source failed", String((e as Error)?.message || e).slice(0, 120)), [] as T[]));
  // (a live app of the company's: company_app live 1, by name)
  const liveApp = (co: string, name: string) => `EXISTS (SELECT 1 FROM company_app a WHERE a.company_id = ${co} AND a.name = ${name} AND a.live = 1)`;
  const [apps, domains, mail, phones, wa, gbp, ads, kept, people] = await Promise.all([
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
    q<{ c: string; ran: number }>(`SELECT company_id AS c, MAX(live = 1 OR status = 'active' OR invoiced_micros > 0) AS ran FROM ad_campaign WHERE company_id IN ${IN} GROUP BY 1`),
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
  for (const r of ads) if (at(r.c)) at(r.c)!.ads = r.ran ? "ran" : "made";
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
 *  emails) with its plan (for now each type's default) and where each item stands */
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
  const items = Object.fromEntries(SETUP_ITEM_IDS.map((k) => [k, { planned: 0, done: 0, started: 0, later: 0 }])) as SetupReport["items"];
  const companies = cos.map((c) => {
    const f = facts.get(c.id) ?? noFacts();
    const rows = planRows(defaultPlan(c.type, { noStripe: f.noStripe }), f);
    for (const r of rows) {
      const n = items[r.item];
      n.planned++;
      if (r.state !== "open") n[r.state]++;
    }
    return { id: c.id, slug: c.slug, name: c.name, owner: c.owner, type: c.type || OTHER_TYPE, rows };
  });
  return { companies, items, days, capped: (results ?? []).length >= (o.limit ?? 500) };
}
