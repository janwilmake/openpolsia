// The rest of each sub-processor (subprocessors.ts has its name and dpa):
// what for and where (the rows of /security, the {{SUBPROCESSORS}} marker,
// price-pages.ts: one row per `row`, only once `listedFrom` has come), what
// the switch "Only use providers with a data processing agreement" turns off (the company page,
// updateCompany), and why one without a DPA stays on. In the page's order.
// A new processor, or a new use: a row with listedFrom null, the 30 days'
// notice by email (dpa.html §5), then listedFrom = the day it takes effect.
// Only one that a company's owner turns on themselves needs no notice.
// Separate controllers (controller: true; sign-in, Google's APIs, the ad
// networks, the registrar) are on the same list for the switch, but not our
// sub-processors: the page shows them apart, under CONTROLLERS_HEADING.
// Not here at all: models Cloudflare hosts itself on Workers AI (Deepgram's
// included: Cloudflare runs them on its own infrastructure, under its DPA) and the social networks a company
// connects with its own accounts (subprocessors.ts).
import { RESEARCH_OPEN } from "../capabilities/research/research-price";
import { PHONE_AI_TERMS } from "./phone-ai-terms";
import { AI_MAKERS_FROM, PROCESSORS, type SubprocessorId } from "./subprocessors";
import type { Env } from "./types";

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
  /** Said together with the others of this group, in one line (OFF_TOGETHER); `off` is then only its name there */
  offWith?: keyof typeof OFF_TOGETHER;
  /** Can anyone use it now? Not given: yes. While not, the switch turns nothing off, so it isn't said */
  open?: (env: Partial<Env> | undefined, now: number) => boolean;
  /** Why a processor without a DPA stays on with the switch */
  stays?: string;
  /** A separate controller, not our sub-processor: it decides on the data under its own terms (listed apart, after the sub-processors) */
  controller?: true;
}

export interface Subprocessor extends Detail {
  name: string;
  dpa: boolean;
}

/** On the page since before this list (the sub-processors of 13 December 2026) */
const LISTED = "2026-12-13";
/** Announced by email on 16 December 2026 (notice move-subprocessors-2027-01, 30 days) */
const NOTICED = "2027-01-16";
/** The registrar of the endings Cloudflare doesn't have: a separate controller
 *  like Cloudflare's registrar, so not under the 30 days' notice of dpa.html
 *  §5 (sub-processors); named before founders can buy one (OPENPROVIDER_OPEN; Jan, 20 Dec 2026) */
const OPENPROVIDER_LISTED = "2026-12-20";

/** Microsoft's sign-in is on once its secrets are set (types.ts microsoftOn), not on a day, and the terms and the
 *  privacy policy name it. A separate controller, so listed without waiting for the notice's 16 January (Jan, 30 Dec 2026) */
const MICROSOFT_LISTED = "2026-12-30";

/** Google and Microsoft at a sign-in (Jan, 29 Dec 2026): no DPA fits, so waiting for one kept it off for ever */
const SIGNIN_STAYS = "sign-in: the person signs in with their own account there, under Google's or Microsoft's own terms; it opens nothing of the company's files (app-company-run.ts)";
/** Off with the switch too, though it is no processor's: env.COMPANY for someone signed in to an app (app-company-run.ts) */
const APP_FILES_OFF = "Apps showing this company's files, team or other details to people who sign in (your AI can still use those apps for you)";
/** What goes off together, as one line made from the names that are off */
const OFF_TOGETHER = {
  ads: (names: string[]) => `New ads on ${names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`}`
};

const DETAILS: readonly Detail[] = [
  // ----- Our sub-processors (dpa.html §5): they process the data only for us -----
  { id: "cloudflare", row: "cloudflare", uses: "Hosting, databases, files, Git repos, email to <em>name</em>@openpolsia.app, own domains, calls in apps, AI models in apps (Workers AI, AI Gateway; also partner models such as Deepgram's speech models, hosted by Cloudflare on its own infrastructure; Cloudflare keeps the data only as long as needed to run the model), browser rendering, bot checks. Everything stored on the service", region: "Global network; D1 in the EU (the old one a backup in Western Europe until 24 January 2027); EU companies' databases, files and Git repos (older ones once moved) in the EU, the others' files (R2) in Western Europe", listedFrom: LISTED, off: null },
  // Reached only through Cloudflare AI Gateway with Unified Billing (Cloudflare holds the keys and pays them):
  // Cloudflare's sub-processors, under Cloudflare's DPA (dpa: true in subprocessors.ts). Named so customers see where data goes
  { id: "anthropic", row: "ai-models", uses: "Only when an app uses one of their AI models, through Cloudflare AI Gateway: what the app sends to the model, and its answer. Cloudflare's sub-processors for AI Gateway, under Cloudflare's data processing agreement (Cloudflare holds the accounts with them); the gateway's log keeps no prompts or answers", region: "US", listedFrom: LISTED, off: "Anthropic's models in apps" },
  { id: "openai", row: "ai-models", listedFrom: LISTED, off: "OpenAI's models in apps" },
  { id: "google-ai", row: "ai-models", listedFrom: LISTED, off: "Google's models in apps" },
  { id: "ai-makers", row: "ai-makers", uses: "Only when an app uses a model of another maker in Cloudflare's catalog (such as xAI, Black Forest Labs, Alibaba, ByteDance, MiniMax, ElevenLabs), through Cloudflare AI Gateway: what the app sends to the model, and its answer. Cloudflare holds the accounts with them; the gateway's log keeps no prompts or answers", region: "Mostly the US, also China and elsewhere: each maker's own", listedFrom: AI_MAKERS_FROM, open: (_, now) => !!AI_MAKERS_FROM && Date.parse(AI_MAKERS_FROM) <= now, off: "AI models in apps of makers other than Cloudflare, Anthropic, OpenAI and Google" },
  { id: "stripe", row: "stripe", uses: "The plan, wallet and domain payments; companies' payments (Stripe Connect); the ID check before a first ad (Stripe Identity). For some things, such as fraud checks and its legal duties, Stripe decides itself how it uses the data, under its own terms", region: "US, Ireland", listedFrom: LISTED, off: null, stays: "payments: the company's own Stripe account; for some things, such as fraud checks, Stripe decides itself how it uses the data" },
  { id: "resend", row: "resend", uses: "Sending email; email to your own domain", region: "US", listedFrom: LISTED, off: "Email from the company and its apps, and forwarding its email to you (sign-in links still go out)" },
  { id: "twilio", row: "twilio", uses: "Phone numbers, calls and texts, when a company turns phone on. For some things, such as stopping abuse and improving its services, Twilio decides itself how it uses the data, under its own terms", region: "US", listedFrom: LISTED, off: "Phone: numbers, calls and texts, so also AI on the phone" },
  // Wilmake's own Claude isn't here (Jan, 20 Dec 2026): we don't use it on what is in a customer's company. Before that
  // changes (building a founder's first version, or support): a row here, the lines in /dpa, /privacy and /security, 30 days' notice
  // On the public page from 16 January 2027 (NOTICED)
  // Unipile: off since 18 Dec 2026 (UNIPILE_CONNECT) and no account uses it, so not listed, though the notice named it.
  // Before it is on again: the DPA signed, a day here, 30 days' notice. It connects through proxy providers, also outside the EU
  { id: "unipile", row: "unipile", uses: "Only for LinkedIn and Instagram accounts connected through it: the account's session, its messages, comments and posts. Unipile connects through proxy providers, also outside the EU", region: "France; proxies also outside the EU", listedFrom: null, open: (env) => env?.UNIPILE_CONNECT === "on", off: "LinkedIn and Instagram through Unipile: inbox, messages, comments, posts" },
  { id: "whatsapp", row: "whatsapp", uses: "WhatsApp messages, when a company turns WhatsApp on", region: "US", listedFrom: NOTICED, off: "WhatsApp" },
  // No 30 days' notice: only for companies whose owner turned it on (phone-ai-optin.ts), which is their permission (dpa.html section 5)
  { id: "openai-voice", row: "openai-voice", uses: "Only after your yes, for AI on the phone: the sound of the calls an AI answers or makes, what is said, and what the company's phone app tells the AI. Through our own account at OpenAI, which doesn't train its models with it. OpenAI may keep it for a while. Logs to look into abuse it keeps generally up to 30 days, it says, with exceptions, so it can be longer", region: "Ireland (our contract is with OpenAI Ireland Ltd.); also processed in the US", listedFrom: PHONE_AI_TERMS.effectiveAt.slice(0, 10), off: "An AI that answers or makes phone calls" },
  // Only our own companies have it (RESEARCH_OPEN), so not listed. Before founders do: a day here, 30 days' notice
  { id: "scrapecreators", row: "scrapecreators", uses: "Only when your AI looks up public pages, posts or ads for you: the page, name or words it looks for", region: "US", listedFrom: null, open: () => RESEARCH_OPEN.founders, off: "Research: looking up public pages, posts and ads of other businesses" },
  // ----- Separate controllers (Jan, 15 Dec 2026): not our sub-processors; each decides on the data under its own
  // terms. Listed apart on the page. The switch still turns off those with an `off` (unchanged) -----
  { id: "cloudflare-registrar", row: "cloudflare-registrar", controller: true, uses: "Domains bought here: the registrant's contact details, under the registrar's and the registry's own terms", region: "US; the registry's country", listedFrom: LISTED, off: null, stays: "the registrant's own details, not its customers' data" },
  { id: "openprovider", row: "openprovider", controller: true, uses: "Domains bought or moved here with an ending Cloudflare doesn't have (such as .nl or .eu): the registrant's contact details and, where the registry asks for it, the company's number, under the registrar's and the registry's own terms", region: "Netherlands; the registry's country", listedFrom: OPENPROVIDER_LISTED, off: null, stays: "the registrant's own details, not its customers' data" },
  { id: "google-signin", row: "google-signin", controller: true, uses: "Sign-in with Google, yours and your apps' customers', under Google's own terms", region: "US", listedFrom: LISTED, off: null, stays: SIGNIN_STAYS },
  { id: "google-ads", row: "ads", controller: true, uses: "Only when a company runs ads: the approved ads (text, images, landing page, audience, budget) and the advertiser's name, under each network's advertiser terms. A customer list uploaded for an audience would make the network our sub-processor; we don't offer that", region: "US", listedFrom: LISTED, offWith: "ads", off: "Google" },
  { id: "meta-ads", row: "ads", controller: true, listedFrom: LISTED, offWith: "ads", off: "Meta" },
  { id: "snap-ads", row: "ads", controller: true, listedFrom: LISTED, offWith: "ads", off: "Snapchat" },
  { id: "microsoft-ads", row: "ads", controller: true, listedFrom: LISTED, offWith: "ads", off: "Microsoft" },
  // On the public page from 16 January 2027 (NOTICED)
  { id: "microsoft-signin", row: "microsoft-signin", controller: true, uses: "Sign-in with a Microsoft account (personal or work), yours and your apps' customers', where the sign-in page offers it, under Microsoft's own terms", region: "US", listedFrom: MICROSOFT_LISTED, off: null, stays: SIGNIN_STAYS },
  { id: "google-apis", row: "google-apis", controller: true, uses: "Places and PageSpeed Insights for apps, Search Console for own domains: the places searched, the pages measured, the domain's search data, under Google's own terms (Google Maps Platform's controller terms for the EEA)", region: "US", listedFrom: NOTICED, off: "Google Places and PageSpeed in its apps, and Search Console" },
  { id: "tiktok-ads", row: "tiktok-ads", controller: true, uses: "Only when a company runs ads there: the approved ads (text, images, landing page, audience, budget) and the advertiser's name, under TikTok's advertiser terms", region: "US, Singapore", listedFrom: NOTICED, open: (env) => env?.TIKTOK_ADS_OPEN === "1" /* ads-tiktok.ts */, offWith: "ads", off: "TikTok" }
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

/** What the switch turns off now, a line each (the company page and the MCP
 *  answer): of what people can use now, what has no DPA; and APP_FILES_OFF. */
export function switchedOff(env?: Partial<Env>, now = Date.now()): string[] {
  const off = SUBPROCESSORS.filter((s) => !s.dpa && s.off && (!s.open || s.open(env, now)));
  const lines = off.flatMap((s) => {
    if (!s.offWith) return [s.off!];
    const group = off.filter((x) => x.offWith === s.offWith);
    return group[0] === s ? [OFF_TOGETHER[s.offWith](group.map((x) => x.off!))] : [];
  });
  return [...lines, APP_FILES_OFF];
}

// ---------- The public list (/security) ----------

const listed = (s: Subprocessor, now: number) => !!s.listedFrom && Date.parse(s.listedFrom) <= now;
/** Is this sub-processor on the list now (its 30 days' notice run, dpa.html §5)? */
export const listedNow = (id: SubprocessorId, now = Date.now()): boolean => SUBPROCESSORS.some((s) => s.id === id && listed(s, now));

/** The heading of the second group in the table (/security, /dpa Annex 3) */
export const CONTROLLERS_HEADING = "Separate controllers, not our sub-processors: each decides on the data it receives under its own terms";

/** The table's rows on /security and /dpa (Annex 3) at `now`: one per row,
 *  its processors' names joined, only listed ones; the sub-processors
 *  first, then the separate controllers under their own heading. */
export function subprocessorRows(now = Date.now()): string {
  const group = (controller: boolean) => {
    const rows: { names: string[]; first: Subprocessor }[] = [];
    for (const s of SUBPROCESSORS) {
      if (!listed(s, now) || !!s.controller !== controller) continue;
      const r = rows.find((x) => x.first.row === s.row);
      if (r) r.names.push(s.name);
      else rows.push({ names: [s.name], first: s });
    }
    return rows.map((r) => `<tr><td>${r.names.join(", ")}</td><td>${r.first.uses ?? ""}</td><td>${r.first.region ?? ""}</td></tr>`);
  };
  const controllers = group(true);
  return [...group(false), ...(controllers.length ? [`<tr><th colspan="3">${CONTROLLERS_HEADING}</th></tr>`, ...controllers] : [])].join("\n      ");
}
