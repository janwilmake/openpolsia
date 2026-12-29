// "Block AI and phone services outside the EU" in an EU company (Jan, 28 Dec
// 2026; research/eu-region.md). An EU company (company-region.ts) keeps its
// data in Cloudflare's EU jurisdiction. Two kinds of our services process
// data elsewhere. They work by default; the company's owner can block them,
// both at once (one switch: fewer knobs):
// - "ai": AI models. Apps' env.AI (the libraries' calls too), asked by
//   the company's object with each call's hold (apps.ts aiHold; app-ai.ts
//   reserveAi), so an app's door doesn't carry this file; an AI on the phone
//   (phone-ai.ts); and our own model calls on the company's content: an image
//   described for readFile (file-read.ts), a meeting's live captions (meet.ts),
//   a meeting written out and summarized (meet-events.ts). Workers AI too:
//   Cloudflare runs its models on GPUs worldwide and offers no EU pin for
//   them. (Turning a PDF or a page into text uses no model and stays, like any
//   request Cloudflare processes. The cloud computer's own speech to text runs
//   on that computer, in the EU, and stays.)
// - "phone": Twilio: turning phone on, buying a number, the apps' phone key
//   (their calls, texts, recordings and voicemail), WhatsApp, US texting.
// Not in it: what an app does with the company's own key or Twilio account
// (no host is blocked; the card and /security say so), email (Resend, in the US, for every company), the AI app a
// person connects themselves, and Git repos (git/repo-store.ts).
// It is about where data is processed. "Only use providers with a data processing agreement"
// (customer-data.ts) is about data processing agreements: apart from this.
//
// The switch is a card on the company page (pages/account-pages.ts
// outsideEuCard; outside-eu-switch.ts): only the owner turns it on, and off
// again with their passkey. A refusal gives the link to it; no AI can lift it.
// Stored on the company's row (outside_eu_blocked_at, outside_eu_blocked_by,
// migration 0218): it goes through the trash, a restore and a move.
//
// Other companies: their region comes from the region list (company-region.ts:
// no D1 read in steady state) and nothing else is read.
// Never decided on a failed read: refused with "try again".
import { brandOf } from "./brand";
import { companyRegion } from "./company-region";
import { retryRead } from "./db-retry";

export type OutsideEuService = "ai" | "phone";

export const OUTSIDE_EU_CARD = "outside-eu";
export const OUTSIDE_EU_SWITCH = "Block AI and phone services outside the EU";
/** What it does, off and on: also true for a maker or a place we add later */
export const OUTSIDE_EU_HINT = "Off: AI and phone work, and may process or keep data outside the EU. On: AI models that don't run in the EU, and calls, texts and WhatsApp, stop working. Services your apps use through your own keys aren't blocked.";
/** The old address of the setting: /outside-eu/<company id> leads to the card (links in old chats and emails) */
export const OUTSIDE_EU_PATH = "/outside-eu";
/** The public line (/security, research/eu-region.md) */
export const OUTSIDE_EU_RULE = "In an EU company, AI models and phone may process or keep data outside the EU. The company's owner can block them on the company's page. Services its apps use through the company's own keys aren't blocked.";
/** The audit action (0197's setting was "company.outsideEu", where "on" meant allowed) */
export const OUTSIDE_EU_ACTION = "company.blockOutsideEu";

/** Each service, as an answer names it */
export const OUTSIDE_EU_NAMES: Record<OutsideEuService, string> = { ai: "AI models that don't run in the EU", phone: "phone: calls, texts and WhatsApp" };

export interface OutsideEuState {
  /** An EU company */
  eu: boolean;
  /** Its owner blocks these services (never outside the EU) */
  blocked: boolean;
  /** Since when */
  at: string | null;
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

export const noBlockColumn = (e: unknown) => /no such column|has no column/i.test(String((e as Error)?.message ?? e));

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
  if (region !== "eu") return { eu: false, blocked: false, at: null, name: "", brand: null };
  const hit = cache.get(companyId);
  if (hit && hit.until > now) return hit.s;
  type Row = { name: string | null; brand: string | null; outside_eu_blocked_at?: string | null };
  const one = (cols: string) => retryRead(() => db.prepare(`SELECT ${cols} FROM "company" WHERE id = ?`).bind(companyId).first<Row>(), `outside_eu:${companyId}`);
  let r: Row | null;
  try {
    r = await one("name, brand, outside_eu_blocked_at");
  } catch (e) {
    if (!noBlockColumn(e)) {
      console.error("outside-EU block not read", String(e).slice(0, 120));
      throw new OutsideEuUnreadable();
    }
    // Before migration 0218: nobody could turn it on
    r = await one("name, brand").catch(() => {
      throw new OutsideEuUnreadable();
    });
  }
  const s: OutsideEuState = { eu: true, blocked: !!r?.outside_eu_blocked_at, at: r?.outside_eu_blocked_at || null, name: r?.name || "This company", brand: r?.brand ?? null };
  if (cache.size > 5000) cache.clear();
  cache.set(companyId, { s, until: now + OUTSIDE_EU_CACHE_MS });
  return s;
}

/** The card, on the company's page (by id: that address leads to its slug's) */
export const outsideEuCardPath = (companyId: string): string => `/dashboard/${encodeURIComponent(companyId)}#${OUTSIDE_EU_CARD}`;
/** ... on its brand's site */
export const outsideEuLink = (s: Pick<OutsideEuState, "brand">, companyId: string): string => `https://${brandOf(s.brand).siteDomain}${outsideEuCardPath(companyId)}`;

/** The refusal: what is blocked, by whom, and where only they turn it off */
export const outsideEuRefusalText = (s: Pick<OutsideEuState, "name" | "brand">, companyId: string, service: OutsideEuService): string =>
  `Not done: the owner of ${s.name} blocks AI and phone services outside the EU (${OUTSIDE_EU_NAMES[service]}). Don't do it another way through a service outside the EU. Only the owner turns the block off, signed in, with their passkey: ${outsideEuLink(s, companyId)}`;

/** An app, its payments or the phone out of a company whose owner blocks AI
 *  and phone outside the EU, into one that doesn't: they would work there.
 *  Only the owner decides it, on the company page: no argument of a call can
 *  say yes. Asked before a move begins, when a stopped one goes on, and just
 *  before it switches (mcp-move.ts, app-move-job.ts). null: it may move.
 *  Throws OutsideEuUnreadable. fresh: not from the cache. */
export async function blockLeft(db: D1Database, from: { id: string; name: string }, to: { id: string; name: string }, fresh = false): Promise<string | null> {
  if (from.id === to.id) return null;
  if (fresh) for (const c of [from, to]) forgetOutsideEu(c.id);
  const [a, b] = await Promise.all([outsideEuState(db, from.id), outsideEuState(db, to.id)]);
  if (!a.blocked || b.blocked) return null;
  const lift = `turns the block off in ${from.name}, with their passkey: ${outsideEuLink(a, from.id)}`;
  return (
    `Not moved: the owner blocks AI and phone services outside the EU in ${from.name}, not in ${to.name}, so the app could use them there. Only the owner decides this, signed in. ` +
    (b.eu ? `They turn the same block on in ${to.name} (they can turn it off there after the move, with their passkey): ${outsideEuLink(b, to.id)}. Or the owner ${lift}` : `${to.name} isn't an EU company and has no such block, so the owner first ${lift}`)
  );
}

/** A refusal of outsideEuRefusal (not its "try again"); app-ai.ts knows it by the link's end */
export const isOutsideEuRefusal = (text: string): boolean => text.startsWith("Not done: ") && text.includes(`#${OUTSIDE_EU_CARD}`);

/** Before a service processes this company's data outside the EU: null when
 *  it may (no block, or not an EU company), else what to answer.
 *  No database (a test's context): null, as before. */
export async function outsideEuRefusal(db: D1Database | undefined | null, companyId: string, service: OutsideEuService): Promise<string | null> {
  if (!db) return null;
  try {
    return await outsideEuRefusalStrict(db, companyId, service);
  } catch (e) {
    return String((e as Error)?.message || new OutsideEuUnreadable().message);
  }
}

/** ... for work that is tried again later (a meeting's transcript): a state
 *  that can't be read throws, so it is retried instead of ended as refused. */
export async function outsideEuRefusalStrict(db: D1Database, companyId: string, service: OutsideEuService): Promise<string | null> {
  const s = await outsideEuState(db, companyId);
  return s.blocked ? outsideEuRefusalText(s, companyId, service) : null;
}
