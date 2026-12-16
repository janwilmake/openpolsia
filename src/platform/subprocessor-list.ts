// The rest of each sub-processor (subprocessors.ts has its name and dpa):
// what for and where (the rows of /security, the {{SUBPROCESSORS}} marker,
// price-pages.ts: one row per `row`, only once `listedFrom` has come), what
// the switch "This company holds customer data" turns off (the company page,
// updateCompany), and why one without a DPA stays on. In the page's order.
// A new processor, or a new use: a row with listedFrom null, the 30 days'
// notice by email (dpa.html §5), then listedFrom = the day it takes effect.
import { PROCESSORS, type SubprocessorId } from "./subprocessors";

interface Detail {
  id: SubprocessorId;
  /** Processors with the same row share one line on the page: its text and region are the first one's */
  row: string;
  /** What for, and what it receives (the page's HTML); only the first of a row */
  uses?: string;
  region?: string;
  /** On the public page from this day (ISO), or null: not announced yet (30 days' notice first) */
  listedFrom: string | null;
  /** What the switch turns off while there is no DPA (the company page says it), or null: never switched off, see `stays` */
  off: string | null;
  /** Why a processor without a DPA stays on with the switch */
  stays?: string;
}

export interface Subprocessor extends Detail {
  name: string;
  dpa: boolean;
}

/** On the page since before this list (the sub-processors of 13 December 2026) */
const LISTED = "2026-12-13";

const DETAILS: readonly Detail[] = [
  { id: "cloudflare", row: "cloudflare", uses: "Hosting, databases, files, Git repos, email to <em>name</em>@openpolsia.app, own domains, calls in apps, AI models in apps (Workers AI, AI Gateway), browser rendering, bot checks. Everything stored on the service", region: "Global network; D1 and R2 in Western Europe", listedFrom: LISTED, off: null },
  { id: "cloudflare-registrar", row: "cloudflare-registrar", uses: "Domains bought here: the registrant's contact details", region: "US; the registry's country", listedFrom: LISTED, off: null, stays: "the registrant's own details, not its customers' data" },
  { id: "stripe", row: "stripe", uses: "The plan, wallet and domain payments; companies' payments (Stripe Connect); the ID check before a first ad (Stripe Identity)", region: "US, Ireland", listedFrom: LISTED, off: null, stays: "payments: the company's own Stripe account, under Stripe's own terms" },
  { id: "resend", row: "resend", uses: "Sending email; email to your own domain", region: "US", listedFrom: LISTED, off: "Email from the company and its apps (only sign-in links still go out)" },
  { id: "google-signin", row: "google-signin", uses: "Sign-in, yours and your apps' customers'", region: "US", listedFrom: LISTED, off: "Sign-in with Google in its apps (email links still work)" },
  { id: "twilio", row: "twilio", uses: "Phone numbers, calls and texts, when a company turns phone on", region: "US", listedFrom: LISTED, off: "Phone: numbers, calls and texts" },
  { id: "anthropic", row: "ai-models", uses: "Only when an app uses one of their AI models (through Cloudflare AI Gateway): what the app sends to the model, and its answer", region: "US", listedFrom: LISTED, off: "Anthropic's models in apps" },
  { id: "openai", row: "ai-models", listedFrom: LISTED, off: "OpenAI's models in apps" },
  { id: "google-ai", row: "ai-models", listedFrom: LISTED, off: "Google's models in apps" },
  { id: "google-ads", row: "ads", uses: "Only when a company runs ads: the approved ads (text, images, landing page, audience, budget) and the advertiser's name", region: "US", listedFrom: LISTED, off: "New ads on Google" },
  { id: "meta-ads", row: "ads", listedFrom: LISTED, off: "New ads on Meta" },
  { id: "snap-ads", row: "ads", listedFrom: LISTED, off: "New ads on Snapchat" },
  { id: "microsoft-ads", row: "ads", listedFrom: LISTED, off: "New ads on Microsoft" },
  // Wilmake's own Claude (Jan, 15 Dec 2026): building in a company when asked ("Jan builds", start-build.ts) and support;
  // on the page from the day its notice (move-subprocessors-2027-01) gives, 30 days after it
  { id: "anthropic-claude", row: "anthropic-claude", uses: "Only when you ask us to build in your company, or for support: what Claude reads there for that work (Claude Team, under Anthropic's commercial terms and data processing addendum)", region: "US", listedFrom: "2027-01-16", off: null, stays: "only on your request; with the switch on, our connection too needs the AI confirmation" },
  // Not on the public page yet: 30 days' notice first (dpa.html §5)
  { id: "microsoft-signin", row: "microsoft-signin", uses: "Sign-in, yours and your apps' customers'", region: "US", listedFrom: null, off: "Sign-in with Microsoft in its apps (email links still work)" },
  { id: "google-apis", row: "google-apis", uses: "Places and PageSpeed Insights for apps, Search Console for own domains: the places searched, the pages measured, the domain's search data", region: "US", listedFrom: null, off: "Google Places and PageSpeed in its apps; Search Console" },
  { id: "unipile", row: "unipile", uses: "Only for LinkedIn and Instagram accounts connected through it: the account's session, its messages, comments and posts", region: "France", listedFrom: null, off: "LinkedIn and Instagram through Unipile: inbox, messages, comments, posts" },
  { id: "deepgram", row: "deepgram", uses: "Only when an app or a meeting uses Deepgram's speech models (through Cloudflare Workers AI): the audio or text, and the answer", region: "US", listedFrom: null, off: "Deepgram's speech models: transcripts in apps and meetings, reading aloud" },
  { id: "tiktok-ads", row: "tiktok-ads", uses: "Only when a company runs ads there: the approved ads (text, images, landing page, audience, budget) and the advertiser's name", region: "US, Singapore", listedFrom: null, off: "New ads on TikTok" },
  { id: "whatsapp", row: "whatsapp", uses: "WhatsApp messages, when a company turns WhatsApp on", region: "US", listedFrom: null, off: "WhatsApp" }
];

/** Every sub-processor, in the page's order, with its name and dpa as subprocessors.ts says (read live) */
export const SUBPROCESSORS: readonly Subprocessor[] = DETAILS.map((d) => ({
  ...d,
  get name() {
    return PROCESSORS[d.id].name;
  },
  get dpa() {
    return PROCESSORS[d.id].dpa;
  }
}));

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
    if (r) r.names.push(s.name);
    else rows.push({ names: [s.name], first: s });
  }
  return rows.map((r) => `<tr><td>${r.names.join(", ")}</td><td>${r.first.uses ?? ""}</td><td>${r.first.region ?? ""}</td></tr>`).join("\n      ");
}
