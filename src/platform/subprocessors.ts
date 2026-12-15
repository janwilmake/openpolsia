// Our sub-processors, in one place (Jan, 15 Dec 2026): who gets a company's
// data, for what, where, and whether we signed a data processing agreement
// (DPA) with them. Three things read this list, so they can't drift:
// - the public list on /security (the {{SUBPROCESSORS}} marker,
//   price-pages.ts): one row per `row`, only once `listedFrom` has come;
// - the company switch "This company holds customer data" (customer-data.ts):
//   with it on, requireDpa refuses every feature of a processor without a
//   DPA (`off` says which, on the company page);
// - scripts/subprocessors-test.ts: every processor is on the page, every
//   requireDpa names one of these.
// When a DPA is signed: dpa: true here (the switch then lets it through).
// A new processor, or a new use: a row with listedFrom null, the 30 days'
// notice by email (dpa.html §5), then listedFrom = the day it takes effect.

export type SubprocessorId =
  | "cloudflare"
  | "cloudflare-registrar"
  | "stripe"
  | "resend"
  | "google-signin"
  | "microsoft-signin"
  | "google-apis"
  | "twilio"
  | "whatsapp"
  | "anthropic"
  | "openai"
  | "google-ai"
  | "deepgram"
  | "unipile"
  | "google-ads"
  | "meta-ads"
  | "snap-ads"
  | "microsoft-ads"
  | "tiktok-ads";

export interface Subprocessor {
  id: SubprocessorId;
  /** As on the page (one row joins the names of its processors with ", ") */
  name: string;
  /** Processors with the same row share one line on the page: its text and region are the first one's */
  row: string;
  /** What for, and what it receives (the page's HTML) */
  uses: string;
  region: string;
  /** A signed DPA: the switch lets it through */
  dpa: boolean;
  /** On the public page from this day (ISO), or null: not announced yet (30 days' notice first) */
  listedFrom: string | null;
  /** What the switch turns off while dpa is false (the company page says it), or null: never switched off, see `stays` */
  off: string | null;
  /** Why a processor without a DPA stays on with the switch (for the page and the PR's reader) */
  stays?: string;
}

/** On the page since before this list (the sub-processors of 13 December 2026) */
const LISTED = "2026-12-13";

export const SUBPROCESSORS: readonly Subprocessor[] = [
  {
    id: "cloudflare",
    name: "Cloudflare",
    row: "cloudflare",
    uses: "Hosting, databases, files, Git repos, email to <em>name</em>@openpolsia.app, own domains, calls in apps, AI models in apps (Workers AI, AI Gateway), browser rendering, bot checks. Everything stored on the service",
    region: "Global network; D1 and R2 in Western Europe",
    dpa: true,
    listedFrom: LISTED,
    off: null
  },
  {
    id: "cloudflare-registrar",
    name: "Cloudflare Registrar and the registry",
    row: "cloudflare-registrar",
    uses: "Domains bought here: the registrant's contact details",
    region: "US; the registry's country",
    dpa: false,
    listedFrom: LISTED,
    off: null,
    stays: "the registrant's own details, not its customers' data"
  },
  {
    id: "stripe",
    name: "Stripe",
    row: "stripe",
    uses: "The plan, wallet and domain payments; companies' payments (Stripe Connect); the ID check before a first ad (Stripe Identity)",
    region: "US, Ireland",
    dpa: false,
    listedFrom: LISTED,
    off: null,
    stays: "payments: the company's own Stripe account, under Stripe's own terms"
  },
  {
    id: "resend",
    name: "Resend",
    row: "resend",
    uses: "Sending email; email to your own domain",
    region: "US",
    dpa: false,
    listedFrom: LISTED,
    off: "Email from the company and its apps (only sign-in links still go out)"
  },
  {
    id: "google-signin",
    name: "Google",
    row: "google-signin",
    uses: "Sign-in, yours and your apps' customers'",
    region: "US",
    dpa: false,
    listedFrom: LISTED,
    off: "Sign-in with Google in its apps (email links still work)"
  },
  {
    id: "twilio",
    name: "Twilio",
    row: "twilio",
    uses: "Phone numbers, calls and texts, when a company turns phone on",
    region: "US",
    dpa: false,
    listedFrom: LISTED,
    off: "Phone: numbers, calls and texts"
  },
  {
    id: "anthropic",
    name: "Anthropic",
    row: "ai-models",
    uses: "Only when an app uses one of their AI models (through Cloudflare AI Gateway): what the app sends to the model, and its answer",
    region: "US",
    dpa: false,
    listedFrom: LISTED,
    off: "Anthropic's models in apps"
  },
  {
    id: "openai",
    name: "OpenAI",
    row: "ai-models",
    uses: "",
    region: "",
    dpa: false,
    listedFrom: LISTED,
    off: "OpenAI's models in apps"
  },
  {
    id: "google-ai",
    name: "Google",
    row: "ai-models",
    uses: "",
    region: "",
    dpa: false,
    listedFrom: LISTED,
    off: "Google's models in apps"
  },
  {
    id: "google-ads",
    name: "Google Ads",
    row: "ads",
    uses: "Only when a company runs ads: the approved ads (text, images, landing page, audience, budget) and the advertiser's name",
    region: "US",
    dpa: false,
    listedFrom: LISTED,
    off: "New ads on Google"
  },
  { id: "meta-ads", name: "Meta", row: "ads", uses: "", region: "", dpa: false, listedFrom: LISTED, off: "New ads on Meta" },
  { id: "snap-ads", name: "Snap", row: "ads", uses: "", region: "", dpa: false, listedFrom: LISTED, off: "New ads on Snapchat" },
  { id: "microsoft-ads", name: "Microsoft Advertising", row: "ads", uses: "", region: "", dpa: false, listedFrom: LISTED, off: "New ads on Microsoft" },
  // Not on the public page yet: 30 days' notice first (dpa.html §5)
  {
    id: "microsoft-signin",
    name: "Microsoft",
    row: "microsoft-signin",
    uses: "Sign-in, yours and your apps' customers'",
    region: "US",
    dpa: false,
    listedFrom: null,
    off: "Sign-in with Microsoft in its apps (email links still work)"
  },
  {
    id: "google-apis",
    name: "Google",
    row: "google-apis",
    uses: "Places and PageSpeed Insights for apps, Search Console for own domains: the places searched, the pages measured, the domain's search data",
    region: "US",
    dpa: false,
    listedFrom: null,
    off: "Google Places and PageSpeed in its apps; Search Console"
  },
  {
    id: "unipile",
    name: "Unipile",
    row: "unipile",
    uses: "Only for LinkedIn and Instagram accounts connected through it: the account's session, its messages, comments and posts",
    region: "France",
    dpa: false,
    listedFrom: null,
    off: "LinkedIn and Instagram through Unipile: inbox, messages, comments, posts"
  },
  {
    id: "deepgram",
    name: "Deepgram",
    row: "deepgram",
    uses: "Only when an app or a meeting uses Deepgram's speech models (through Cloudflare Workers AI): the audio or text, and the answer",
    region: "US",
    dpa: false,
    listedFrom: null,
    off: "Deepgram's speech models: transcripts in apps and meetings, reading aloud"
  },
  { id: "tiktok-ads", name: "TikTok", row: "tiktok-ads", uses: "Only when a company runs ads there: the approved ads (text, images, landing page, audience, budget) and the advertiser's name", region: "US, Singapore", dpa: false, listedFrom: null, off: "New ads on TikTok" },
  {
    id: "whatsapp",
    name: "Meta (WhatsApp)",
    row: "whatsapp",
    uses: "WhatsApp messages, when a company turns WhatsApp on",
    region: "US",
    dpa: false,
    listedFrom: null,
    off: "WhatsApp"
  }
];

const BY_ID = new Map(SUBPROCESSORS.map((s) => [s.id, s]));

export function subprocessor(id: SubprocessorId): Subprocessor {
  const s = BY_ID.get(id);
  if (!s) throw new Error(`Not a sub-processor: ${id}`);
  return s;
}

/** The name in a refusal: "Anthropic", "Meta (WhatsApp)" */
const nameOf = (s: Subprocessor) => s.name;

/** The refusal (Jan's words). */
export const dpaRefusal = (id: SubprocessorId): string =>
  `This company holds customer data, so it only uses processors with a DPA; ${nameOf(subprocessor(id))} has none yet. An admin can change this in the company's settings.`;

/** Why `id` may not get this company's data now, or null: the switch's
 *  rule, apart from where the switch is read (unit-tested). */
export function dpaRefuses(customerData: boolean, id: SubprocessorId): string | null {
  return customerData && !subprocessor(id).dpa ? dpaRefusal(id) : null;
}

// ---------- The company's switch, read where a processor is called ----------

/** How long a worker keeps a company's switch (a change in another worker
 *  shows within this; the one that changed it drops its copy at once). */
export const SWITCH_CACHE_MS = 30_000;
const cache = new Map<string, { on: boolean; until: number }>();

/** Forget the copies of one company's switch (customer-data.ts, after a change). */
export const forgetSwitch = (companyId?: string) => (companyId ? cache.delete(companyId) : cache.clear());

/** The company's switch "This company holds customer data" (company.customer_data_at,
 *  migration 0154). Before the migration, or a company we can't read: off
 *  for a missing column, on (closed) for anything else that fails. */
export async function holdsCustomerData(db: D1Database, companyId: string, now = Date.now()): Promise<boolean> {
  if (!companyId) return false;
  const c = cache.get(companyId);
  if (c && c.until > now) return c.on;
  let on: boolean;
  try {
    const r = await db.prepare(`SELECT customer_data_at FROM "company" WHERE id = ?`).bind(companyId).first<{ customer_data_at: string | null }>();
    on = !!r?.customer_data_at;
  } catch (e) {
    if (!/no such (column|table)/i.test(String((e as Error)?.message ?? e))) {
      console.error("customer data switch not read", String(e).slice(0, 120));
      return true;
    }
    on = false;
  }
  if (cache.size > 5000) cache.clear();
  cache.set(companyId, { on, until: now + SWITCH_CACHE_MS });
  return on;
}

/** The one check before a company's data goes to a sub-processor: null when
 *  it may, else the refusal to show (dpaRefusal). Every call site of a
 *  processor without a DPA asks this, with that processor's id. */
export async function requireDpa(db: D1Database, companyId: string, id: SubprocessorId): Promise<string | null> {
  if (subprocessor(id).dpa) return null;
  return dpaRefuses(await holdsCustomerData(db, companyId), id);
}

/** What the switch turns off now (the company page and the MCP answer). */
export const switchedOff = (): string[] => SUBPROCESSORS.filter((s) => !s.dpa && s.off).map((s) => s.off!);

// ---------- The public list (/security) ----------

const listed = (s: Subprocessor, now: number) => !!s.listedFrom && Date.parse(s.listedFrom) <= now;

/** The table's rows on /security at `now`: one per row, its processors'
 *  names joined, only listed ones. */
export function subprocessorRows(now = Date.now()): string {
  const rows: { names: string[]; first: Subprocessor }[] = [];
  for (const s of SUBPROCESSORS) {
    if (!listed(s, now)) continue;
    const r = rows.find((x) => x.first.row === s.row);
    if (r) r.names.push(nameOf(s));
    else rows.push({ names: [nameOf(s)], first: s });
  }
  return rows.map((r) => `<tr><td>${r.names.join(", ")}</td><td>${r.first.uses}</td><td>${r.first.region}</td></tr>`).join("\n      ");
}
