// Services outside the EU in an EU company (Jan, 24 Dec 2026;
// research/eu-region.md, design point 5 of research/eu-storage.md: "What
// leaves the EU is off, or said"). An EU company (company-region.ts) keeps
// its data in Cloudflare's EU jurisdiction. Three of our services send it
// elsewhere, so there they are off until the founder (the company's owner)
// says yes, once for the three (one switch: fewer knobs):
// - "ai": AI models. Apps' env.AI (the libraries' calls too), asked by
//   the company's object with each call's hold (apps.ts aiHold; app-ai.ts
//   reserveAi), so an app's door doesn't carry this file; and our own
//   model calls on the company's content: an image described for readFile
//   (file-read.ts), a meeting written out and summarized (meet-events.ts). Workers AI too: Cloudflare runs its models
//   on GPUs worldwide and offers no EU pin for them; it keeps nothing, but
//   what a model is sent leaves the EU. (Turning a PDF or a page into text
//   uses no model and stays, like any request Cloudflare processes.)
// - "phone": Twilio, in the US: turning phone on, buying a number, the
//   apps' phone key (their calls, texts, recordings and voicemail), WhatsApp.
// - "repos": only a Git repo from before the EU storage (git/repo-store.ts)
//   that isn't copied into it yet: commitFolder, push links and an app's
//   live source (repos.ts). It stays readable. An EU company's new repos,
//   and copied ones, are stored in the EU and ask nothing. Once every repo
//   is copied (repo-eu.ts), this one goes.
// The refusal says in one line what leaves and to whom, and gives the page
// where the founder says yes (outside-eu-page.ts, signed in as the owner; or
// their yes in the chat with "Confirm in the chat" on: confirm-in-chat.ts).
// Stored on the company's row (company.outside_eu_at, outside_eu_by,
// migration 0197): it goes through the trash, a restore and a move.
//
// Other companies: no change. Their region comes from the region list
// (company-region.ts: no D1 read in steady state) and nothing else is read.
// Never decided on a failed read: refused with "try again".
import { brandOf } from "./brand";
import { companyRegion } from "./company-region";
import { retryRead } from "./db-retry";

export type OutsideEuService = "ai" | "phone" | "repos";

export const OUTSIDE_EU_LABEL = "Services outside the EU";
/** The founder's page (outside-eu-page.ts): /outside-eu/<company id> */
export const OUTSIDE_EU_PATH = "/outside-eu";
export const outsideEuPath = (companyId: string): string => `${OUTSIDE_EU_PATH}/${encodeURIComponent(companyId)}`;
/** The public line (/security, research/eu-region.md) */
export const OUTSIDE_EU_RULE = "In an EU company, AI models outside the EU, phone and Git repos not yet stored in the EU work only after the founder's yes.";
/** The three, as our pages name them */
export const OUTSIDE_EU_NAMES = "AI models, phone and Git repos not yet stored in the EU";
/** The audit action */
export const OUTSIDE_EU_ACTION = "company.outsideEu";

/** Each service: what leaves the EU, and to whom (one line, after a colon) */
export const OUTSIDE_EU_LEAVES: Record<OutsideEuService, { name: string; leaves: string }> = {
  ai: { name: "AI models", leaves: "what a model is sent (prompts, files, images, recordings) goes to Cloudflare Workers AI, which runs worldwide, or to the model's maker (Anthropic, OpenAI or Google) in the US" },
  phone: { name: "Phone", leaves: "calls, texts, recordings and voicemail go through Twilio, in the US" },
  repos: { name: "Git repos not yet stored in the EU", leaves: "the files and history of a repo from before are at Cloudflare Artifacts without a region, until we copy it to the EU; new repos are stored in the EU" }
};

export interface OutsideEuState {
  /** An EU company */
  eu: boolean;
  /** The founder said yes (always true outside the EU: nothing to ask) */
  on: boolean;
  /** When and by whom (user id) */
  at: string | null;
  by: string | null;
  name: string;
  brand: string | null;
}

/** Read again within this long in another worker; the one that changed it forgets its copy */
export const OUTSIDE_EU_CACHE_MS = 30_000;
const cache = new Map<string, { s: OutsideEuState; until: number }>();
export const forgetOutsideEu = (companyId?: string) => (companyId ? cache.delete(companyId) : cache.clear());

export class OutsideEuUnreadable extends Error {
  constructor() {
    super("This company's settings couldn't be read just now. Nothing was done. Try again in a minute.");
    this.name = "OutsideEuUnreadable";
  }
}

/** A company's id, not a stand-in for a missing one (an object's 64-hex id, "unknown") */
const knownId = (id: string): boolean => !!id && id !== "unknown" && !/^[0-9a-f]{64}$/.test(id);

const noColumn = (e: unknown) => /no such column|has no column/i.test(String((e as Error)?.message ?? e));

/** The company's state; throws OutsideEuUnreadable when it can't be known
 *  (a move under way: CompanyMovingError, as every call then). */
export async function outsideEuState(db: D1Database, companyId: string, now = Date.now()): Promise<OutsideEuState> {
  // No company id (an object that never stored its own, read as its object
  // id or "unknown"): not known, so never open
  if (!knownId(companyId)) throw new OutsideEuUnreadable();
  const region = await companyRegion({ DB: db }, companyId).catch((e) => {
    if ((e as Error)?.name === "CompanyMovingError") throw e;
    throw new OutsideEuUnreadable();
  });
  if (region !== "eu") return { eu: false, on: true, at: null, by: null, name: "", brand: null };
  const hit = cache.get(companyId);
  if (hit && hit.until > now) return hit.s;
  type Row = { name: string | null; brand: string | null; outside_eu_at?: string | null; outside_eu_by?: string | null };
  const one = (cols: string) => retryRead(() => db.prepare(`SELECT ${cols} FROM "company" WHERE id = ?`).bind(companyId).first<Row>(), `outside_eu:${companyId}`);
  let r: Row | null;
  try {
    r = await one("name, brand, outside_eu_at, outside_eu_by");
  } catch (e) {
    if (!noColumn(e)) {
      console.error("outside-EU switch not read", String(e).slice(0, 120));
      throw new OutsideEuUnreadable();
    }
    // Before migration 0197: off
    r = await one("name, brand").catch(() => {
      throw new OutsideEuUnreadable();
    });
  }
  const s: OutsideEuState = { eu: true, on: !!r?.outside_eu_at, at: r?.outside_eu_at || null, by: r?.outside_eu_by || null, name: r?.name || "This company", brand: r?.brand ?? null };
  if (cache.size > 5000) cache.clear();
  cache.set(companyId, { s, until: now + OUTSIDE_EU_CACHE_MS });
  return s;
}

/** The founder's page for a company, on its brand's site */
export const outsideEuLink = (s: Pick<OutsideEuState, "brand">, companyId: string): string => `https://${brandOf(s.brand).siteDomain}${outsideEuPath(companyId)}`;

/** The refusal: what leaves the EU and to whom, and where the founder says yes */
export const outsideEuRefusalText = (s: Pick<OutsideEuState, "name" | "brand">, companyId: string, service: OutsideEuService): string =>
  `Not done: ${s.name} keeps its data in the EU, and this sends it outside the EU (${OUTSIDE_EU_LEAVES[service].name}): ${OUTSIDE_EU_LEAVES[service].leaves}. ` +
  `Only the founder allows services outside the EU, once, signed in: ${outsideEuLink(s, companyId)} (then try again).`;

/** A refusal of outsideEuRefusal (not its "try again") */
export const isOutsideEuRefusal = (text: string): boolean => text.startsWith("Not done: ") && text.includes(`${OUTSIDE_EU_PATH}/`);

/** Before a service sends this company's data outside the EU: null when it
 *  may (not an EU company, or the founder said yes), else what to answer.
 *  No database (a test's context): null, as before. */
export async function outsideEuRefusal(db: D1Database | undefined | null, companyId: string, service: OutsideEuService): Promise<string | null> {
  if (!db) return null;
  try {
    const s = await outsideEuState(db, companyId);
    return s.on ? null : outsideEuRefusalText(s, companyId, service);
  } catch (e) {
    return String((e as Error)?.message || new OutsideEuUnreadable().message);
  }
}

/** ... for work that is tried again later (a meeting's transcript): a state
 *  that can't be read throws, so it is retried instead of ended as refused. */
export async function outsideEuRefusalStrict(db: D1Database, companyId: string, service: OutsideEuService): Promise<string | null> {
  const s = await outsideEuState(db, companyId);
  return s.on ? null : outsideEuRefusalText(s, companyId, service);
}
