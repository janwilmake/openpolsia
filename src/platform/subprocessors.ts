// Our sub-processors (Jan, 15 Dec 2026): who gets a company's
// data, for what, where, and whether we signed a data processing agreement
// (DPA) with them. Two files, each fact once: here each one's name and
// dpa (every server loads this: requireDpa at the call sites), and in
// subprocessor-list.ts the rest (what for, where, the page's rows, what the
// switch turns off). Three things read them, so they can't drift:
// - the public list on /security (the {{SUBPROCESSORS}} marker,
//   price-pages.ts): one row per `row`, only once `listedFrom` has come;
// - the company switch "Only use providers with a data processing agreement" (customer-data.ts):
//   with it on, requireDpa refuses every feature of a processor without a
//   DPA (`off` says which, on the company page);
// - scripts/subprocessors-test.ts: every processor is on the page, every
//   requireDpa names one of these.
// When a DPA applies: dpa: true here (the switch then lets it through).
// A new processor: its id, name and dpa here, its row in
// subprocessor-list.ts (listedFrom null until its notice has run).
//
// Not sub-processors (no gate, like Stripe's "stays"): the company's own
// connected accounts the social inbox reads and answers (Meta Graph DMs and
// comments, Google Business reviews, YouTube comments, X, Bluesky, Mastodon,
// Telegram): sent at the company's request under the network's own terms
// (dpa.html §5, "Not our sub-processors"). Unipile is different: it
// holds the account's session for us, so it is one (requireDpa).
// Nor Deepgram: its models run on Workers AI, hosted by Cloudflare on its own
// infrastructure, under Cloudflare's DPA (no gate, like Cloudflare's own).
// Anthropic, OpenAI and Google's models in apps (Jan, 15 Dec 2026): dpa: true,
// as apps reach them only through Cloudflare AI Gateway with Unified Billing
// (app-ai-frontier.ts: Cloudflare holds the provider keys and pays them; no
// key of ours), so they are Cloudflare's sub-processors under Cloudflare's
// DPA (Cloudflare's list, 1 Oct 2025, names them under AI Gateway). Our own
// Claude Team account isn't one: not used in a customer's company (Jan, 20 Dec 2026).
// Every other maker the gateway reaches (Jan, 16 Dec 2026: apps may call
// every model in Cloudflare's catalog, app-ai-catalog.ts): one processor,
// "ai-makers", without a DPA; announced first (AI_MAKERS_FROM).
// Separate controllers (controller: true in subprocessor-list.ts) keep
// their id and the switch here; the page lists them apart.
import { retryRead } from "./db-retry";

export type SubprocessorId =
  | "cloudflare"
  | "cloudflare-registrar"
  | "openprovider"
  | "stripe"
  | "resend"
  | "google-signin"
  | "twilio"
  | "anthropic"
  | "openai"
  | "google-ai"
  | "ai-makers"
  | "google-ads"
  | "meta-ads"
  | "snap-ads"
  | "microsoft-ads"
  | "microsoft-signin"
  | "google-apis"
  | "unipile"
  | "tiktok-ads"
  | "whatsapp"
  | "openai-voice"
  | "scrapecreators";

/** Each sub-processor's name (as on the page and in a refusal) and whether
 *  a DPA with it applies (signed, or through its terms). Then dpa: true (the switch then
 *  lets it through). The rest of each: subprocessor-list.ts
 *  resend: its DPA is part of the terms we accepted, so nothing is signed apart (Firmkit's files,
 *  legal/dpa/: resend-dpa-signed). The copy doesn't name Wilmake B.V.: the customer is whoever accepted the
 *  terms. Assumed by Jan on 29 Dec 2026, not checked yet: that the account is in Wilmake B.V.'s name (TODO.md).
 *  If not: false again. A company that had the switch on before waits for its owner's yes (dpa-waits.ts)
 *  twilio: false though its terms hold a DPA too (Jan, 30 Dec 2026): by it (3.4) Twilio also uses calls and
 *  texts for its own purposes, such as improving its products. So phone stays off with the switch
 *  openai-voice: our own account at OpenAI (phone-ai.ts), not Cloudflare's: its own DPA, signed by both on 28 Dec 2026 */
export const PROCESSORS: Record<SubprocessorId, { name: string; dpa: boolean }> = {
  "cloudflare": { name: "Cloudflare", dpa: true },
  "cloudflare-registrar": { name: "Cloudflare Registrar and the registry", dpa: false },
  "openprovider": { name: "Openprovider and the registry", dpa: false },
  "stripe": { name: "Stripe", dpa: false },
  "resend": { name: "Resend", dpa: true },
  "google-signin": { name: "Google", dpa: false },
  "twilio": { name: "Twilio", dpa: false },
  "anthropic": { name: "Anthropic", dpa: true },
  "openai": { name: "OpenAI", dpa: true },
  "google-ai": { name: "Google", dpa: true },
  "ai-makers": { name: "Other AI model makers", dpa: false },
  "google-ads": { name: "Google Ads", dpa: false },
  "meta-ads": { name: "Meta", dpa: false },
  "snap-ads": { name: "Snap", dpa: false },
  "microsoft-ads": { name: "Microsoft Advertising", dpa: false },
  "microsoft-signin": { name: "Microsoft", dpa: false },
  "google-apis": { name: "Google", dpa: false },
  "unipile": { name: "Unipile", dpa: false },
  "tiktok-ads": { name: "TikTok", dpa: false },
  "whatsapp": { name: "Meta (WhatsApp)", dpa: false },
  "openai-voice": { name: "OpenAI (AI on the phone)", dpa: true },
  "scrapecreators": { name: "ScrapeCreators", dpa: false }
};

/** The day apps may send their data to "ai-makers" (the makers of
 *  models in Cloudflare's catalog other than Anthropic, OpenAI and Google,
 *  app-ai.ts), and the day they are on /security (subprocessor-list.ts):
 *  null until the 30 days' notice is sent.
 *  TODO before setting it: bill the reasoning tokens of these makers'
 *  answers (xAI, DeepSeek, ...): app-ai-wire.ts UsageMeter reads them only
 *  in OpenAI's, Anthropic's and Google's usage fields, so a reasoning
 *  model of another maker would be billed below cost. */
export const AI_MAKERS_FROM: string | null = null;

export function subprocessor(id: SubprocessorId): { name: string; dpa: boolean } {
  const s = PROCESSORS[id];
  if (!s) throw new Error(`Not a sub-processor: ${id}`);
  return s;
}

/** The company page's card for its two privacy switches: this one, and an EU
 *  company's block of AI and phone outside the EU (outside-eu.ts) */
export const STRICTER_PRIVACY = "Stricter privacy";
/** The switch's name there (Jan, 29 Dec 2026) */
export const CUSTOMER_DATA_LABEL = "Only use providers with a data processing agreement";
/** Its name until then. The tool texts at /mcp and /claude/mcp still say it
 *  (unreleased.ts), so updateCompany's answer names both, until those are released; a
 *  refusal names only the new one, which is what a person finds. */
export const CUSTOMER_DATA_OLD_LABEL = "This company holds customer data";

/** The refusal. */
export const dpaRefusal = (id: SubprocessorId): string =>
  `This company only uses providers with a data processing agreement (DPA) for all they do with its data; ${subprocessor(id).name} has none. An admin can change this on the company's page, under ${STRICTER_PRIVACY}.`;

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

/** The switch couldn't be read (D1 failed, after retryRead's tries) */
export class SwitchUnreadable extends Error {
  constructor() {
    super("This company's settings couldn't be read just now. Try again in a minute.");
  }
}

/** The company's switch "Only use providers with a data processing agreement" (company.customer_data_at,
 *  migration 0154). Before the migration (no column or table): off. A read
 *  that still fails after retryRead's tries throws SwitchUnreadable: never
 *  decided on a failed read. */
export async function holdsCustomerData(db: D1Database, companyId: string, now = Date.now()): Promise<boolean> {
  if (!companyId) return false;
  const c = cache.get(companyId);
  if (c && c.until > now) return c.on;
  let on: boolean;
  try {
    const r = await retryRead(() => db.prepare(`SELECT customer_data_at FROM "company" WHERE id = ?`).bind(companyId).first<{ customer_data_at: string | null }>(), `customer_data:${companyId}`);
    on = !!r?.customer_data_at;
  } catch (e) {
    if (!/no such (column|table)/i.test(String((e as Error)?.message ?? e))) {
      console.error("customer data switch not read", String(e).slice(0, 120));
      throw new SwitchUnreadable();
    }
    on = false;
  }
  if (cache.size > 5000) cache.clear();
  cache.set(companyId, { on, until: now + SWITCH_CACHE_MS });
  return on;
}

/** requireDpa for work that is tried again later (a cron, a queue, a
 *  webhook the sender repeats): a switch that can't be read throws
 *  SwitchUnreadable, so the caller retries instead of ending it as refused. */
export async function requireDpaStrict(db: D1Database, companyId: string, id: SubprocessorId): Promise<string | null> {
  if (subprocessor(id).dpa) return null;
  return dpaRefuses(await holdsCustomerData(db, companyId), id);
}

/** The one check before a company's data goes to a sub-processor: null when
 *  it may, else the refusal to show (dpaRefusal). Every call site of a
 *  processor without a DPA asks this, with that processor's id. The switch
 *  not read: refused, with "try again" (never the DPA refusal). */
export async function requireDpa(db: D1Database, companyId: string, id: SubprocessorId): Promise<string | null> {
  if (subprocessor(id).dpa) return null;
  try {
    return dpaRefuses(await holdsCustomerData(db, companyId), id);
  } catch (e) {
    if (e instanceof SwitchUnreadable) return e.message;
    throw e;
  }
}
