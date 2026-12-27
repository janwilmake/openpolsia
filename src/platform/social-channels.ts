// Socials per channel (Firmkit company files: plans/setup-plan.md, "Socials
// per channel", Jan 27 Dec 2026): whose account a company needs on each
// network, and where each one stands.
//
// 1. Fixed facts per network (CHANNEL_FACTS): which kinds of account exist
//    and work here. Instagram takes only a professional account, Pinterest a
//    business one; a Facebook Page, a Telegram channel and a Discord server
//    are only ever a company's. Google Business and WhatsApp are their own
//    items of the plan (google-business, whatsapp), not channels here.
// 2. The founder's AI chooses per company and channel, with one line why
//    (the plan's socials item, `channels`): personal (personal is fine),
//    company-later (personal counts for now; a company profile once there
//    are customers or ads), company (only the company's own counts), or no
//    (not for us). Where a network has no personal kind, personal and
//    company-later read as company.
// 3. Our code says where each stands, from the accounts usable in the
//    company now (its own, and the personal ones of the people in it:
//    social/personal.ts USABLE_SCOPES), never from a milestone: none,
//    personal, company, or broken (the login expired or failing).
// 4. A network not everyone can connect here yet (its review of us still
//    runs: business-fit.ts connectableByAnyone) says so in its line, never
//    "connect it": the founder can only make the account.
// 5. A business type with an obvious channel has it as its default
//    (DEFAULT_CHANNELS), for a company whose AI hasn't written a plan. Ours,
//    not theirs, so it never holds a founder back: a channel not everyone
//    can connect yet doesn't count, it is a later step; none that counts:
//    any working account does.
//
// Pure: setup-plan.ts reads the accounts; the checks use it as it is.
import { connectableByAnyone, openSince } from "./business-fit";

/** The channels a plan can name, in the order the AI most often needs them */
export const CHANNELS = ["instagram", "facebook", "linkedin", "x", "tiktok", "youtube", "threads", "bluesky", "pinterest", "mastodon", "reddit", "telegram", "discord"] as const;
export type ChannelId = (typeof CHANNELS)[number];
export const isChannel = (v: unknown): v is ChannelId => typeof v === "string" && (CHANNELS as readonly string[]).includes(v);

/** What the AI chose for a channel */
export const NEEDS = ["personal", "company-later", "company", "no"] as const;
export type Need = (typeof NEEDS)[number];
export const isNeed = (v: unknown): v is Need => typeof v === "string" && (NEEDS as readonly string[]).includes(v);

export type Kind = "personal" | "company";

export interface ChannelFact {
  label: string;
  /** Whose an account can be: a person's own, the company's, or both */
  kinds: readonly Kind[];
  /** How a founder makes the company's own (we never make one for them) */
  make: string;
  /** What else depends on it (ads), for the AI's choice */
  note?: string;
}

/** From docs/social-apps/ and the networks' own rules */
export const CHANNEL_FACTS: Readonly<Record<ChannelId, ChannelFact>> = {
  instagram: { label: "Instagram", kinds: ["personal", "company"], make: "make a business account (Instagram: Add account, then Account type and tools)", note: "a professional account only: a private one can't be connected" },
  facebook: { label: "Facebook", kinds: ["company"], make: "make a Facebook Page", note: "a Page only; Meta ads need one" },
  linkedin: { label: "LinkedIn", kinds: ["personal", "company"], make: "make a LinkedIn company page", note: "a profile or a company page; ads need the page" },
  x: { label: "X", kinds: ["personal", "company"], make: "make an X account for the business" },
  tiktok: { label: "TikTok", kinds: ["personal", "company"], make: "make a TikTok account for the business" },
  youtube: { label: "YouTube", kinds: ["personal", "company"], make: "make a channel for the business (YouTube: Settings, Add or manage your channels)" },
  threads: { label: "Threads", kinds: ["personal", "company"], make: "make a Threads profile from the business's Instagram" },
  bluesky: { label: "Bluesky", kinds: ["personal", "company"], make: "make a Bluesky account for the business" },
  pinterest: { label: "Pinterest", kinds: ["personal", "company"], make: "make a Pinterest business account", note: "a business account only (free to switch)" },
  mastodon: { label: "Mastodon", kinds: ["personal", "company"], make: "make a Mastodon account for the business" },
  reddit: { label: "Reddit", kinds: ["personal", "company"], make: "make a Reddit account for the business" },
  telegram: { label: "Telegram", kinds: ["company"], make: "make a Telegram channel for the business" },
  discord: { label: "Discord", kinds: ["company"], make: "make a Discord server for the business" }
};

/** A channel's networks here (social.ts SOCIAL_NETWORKS): LinkedIn has two */
const NETWORK_CHANNEL: Readonly<Record<string, ChannelId>> = { ...Object.fromEntries(CHANNELS.map((c) => [c, c])), linkedin_page: "linkedin" };
/** The channel of a network; null: none (gbp: its own item) */
export const channelOf = (network: string): ChannelId | null => NETWORK_CHANNEL[network] ?? null;

/** A choice the network can't have (personal where there is no personal kind) as it reads */
export const needOn = (channel: ChannelId, need: Need): Need => (need !== "company" && need !== "no" && !CHANNEL_FACTS[channel].kinds.includes("personal") ? "company" : need);

/** The AI's choice for one channel, as stored in the plan's socials item */
export interface ChannelChoice {
  channel: ChannelId;
  need: Need;
  why?: string;
}
/** Channels in one choice, at most; a channel's why, at most */
export const CHANNELS_MAX = 6;
export const CHANNEL_WHY_MAX = 80;

const company = (channel: ChannelId, why: string): ChannelChoice => ({ channel, need: "company", why });
const personal = (channel: ChannelId, why: string): ChannelChoice => ({ channel, need: "personal", why });
const LOCAL = [company("instagram", "customers look at photos there first"), company("facebook", "locals look up hours and reviews there")];
const SHOP = [company("instagram", "buyers see the products there"), company("facebook", "a Page: buyers ask there, and Meta ads need one")];
const MAKER = [company("instagram", "buyers see the products there"), company("pinterest", "people look for things to buy there")];
/** The channels of a business type's default plan (setup-plan.ts
 *  defaultPlan), by business-fit.ts's ids: only where the channel is obvious
 *  and the default has socials. Not here (downloads, sponsorships, a content
 *  site, a podcast, "other"): none chosen, any working account counts */
export const DEFAULT_CHANNELS: Readonly<Record<string, readonly ChannelChoice[]>> = {
  salon: LOCAL,
  fitness: LOCAL,
  restaurant: LOCAL,
  bakery: LOCAL,
  shop: SHOP,
  dropshipping: SHOP,
  "print-on-demand": MAKER,
  handmade: MAKER,
  coach: [personal("linkedin", "clients choose the person")],
  freelancer: [personal("linkedin", "clients choose the person")],
  "agency-social": [{ channel: "linkedin", need: "company-later", why: "business clients are there" }, company("instagram", "your own feed shows your work")],
  "video-creator": [personal("youtube", "the videos live there"), personal("tiktok", "short clips bring new viewers")]
};

/** One account usable in a company now */
export interface ChannelAccount {
  channel: ChannelId;
  kind: Kind;
  /** Its login expired or fails: it posts nothing */
  broken: boolean;
}

/** A social_account row as setup-plan.ts reads it, for a company */
export interface AccountRow {
  network: string;
  /** Its company_id: the company's, or "user:<id>" (a person's own) */
  scope: string;
  owner_kind: string | null;
  last_error: string | null;
  expires_at: number | null;
  /** It has a refresh token */
  refresh: number | boolean | null;
  /** ms: when that refresh token runs out (LinkedIn's 60 days), null: not said */
  refresh_expires_at?: number | null;
}

/** Whose it is: a person's own scope, a LinkedIn profile and an invited
 *  colleague's are personal; a Page (a network with no personal kind) and
 *  the company's own rows are the company's */
export function accountOf(r: AccountRow, now = Date.now()): ChannelAccount | null {
  const channel = channelOf(r.network);
  if (!channel) return null;
  const companyOnly = !CHANNEL_FACTS[channel].kinds.includes("personal") || r.network === "linkedin_page";
  const kind: Kind = companyOnly ? "company" : r.scope.startsWith("user:") || r.network === "linkedin" || r.owner_kind === "colleague" ? "personal" : "company";
  // (as social.ts accessToken renews it, and the account's page says "connect again": account-socials.ts)
  const broken = r.last_error === "reconnect" || (!!r.expires_at && Number(r.expires_at) <= now && (!r.refresh || (!!r.refresh_expires_at && Number(r.refresh_expires_at) <= now)));
  return { channel, kind, broken };
}

/** Where a channel stands: a working account of the company's, else a
 *  working personal one, else a broken one, else none */
export type ChannelState = "none" | "personal" | "company" | "broken";
export interface ChannelStanding {
  state: ChannelState;
  /** The company's own is there but broken (a personal one may work) */
  companyBroken: boolean;
}
export function standing(channel: ChannelId, accounts: readonly ChannelAccount[]): ChannelStanding {
  const mine = accounts.filter((a) => a.channel === channel);
  const ok = (k: Kind) => mine.some((a) => a.kind === k && !a.broken);
  const companyBroken = !ok("company") && mine.some((a) => a.kind === "company" && a.broken);
  const state: ChannelState = ok("company") ? "company" : ok("personal") ? "personal" : mine.length ? "broken" : "none";
  return { state, companyBroken };
}

/** Done for this choice: personal and company-later take either kind,
 *  company only the company's own; broken never counts; no: nothing asked */
export const channelDone = (need: Need, s: ChannelStanding): boolean => (need === "no" ? true : need === "company" ? s.state === "company" : s.state === "company" || s.state === "personal");

/** Whether a founder can connect what this choice still needs, here and now
 *  (LinkedIn's company page is a network of its own) */
const networkOf = (channel: ChannelId, need: Need): string => (channel === "linkedin" && need === "company" ? "linkedin_page" : channel);
const canConnect = (channel: ChannelId, need: Need): boolean => connectableByAnyone(networkOf(channel, need));
/** A login that expired: connected before, so it can be connected again */
const loginExpired = (need: Need, s: ChannelStanding): boolean => s.companyBroken || (s.state === "broken" && need !== "company");

const NEED_TEXT: Record<Exclude<Need, "no">, string> = { personal: "personal is fine", "company-later": "personal is fine for now", company: "company profile needed" };

const NOT_OPEN = "connecting it here isn't open yet";
/** One channel's line, as the AI and the dashboard read it:
 *  "Instagram: company profile needed (salon: customers look there). Only personal connected. Next: make a business account (…), then connect it."
 *  A network not open to everyone here yet: "Next: make a Facebook Page; connecting it here isn't open yet."
 *  Done: "LinkedIn ✓ personal; company page later." Not for us: "TikTok: not for us." */
export function channelLine(c: ChannelChoice, s: ChannelStanding): string {
  const f = CHANNEL_FACTS[c.channel];
  const need = needOn(c.channel, c.need);
  if (need === "no") return `${f.label}: not for us.`;
  if (channelDone(need, s)) {
    if (s.state === "company") return `${f.label} ✓`;
    return need === "company-later" ? `${f.label} ✓ personal; ${c.channel === "linkedin" ? "company page" : "company profile"} later (customers or ads).` : `${f.label} ✓ personal`;
  }
  const head = `${f.label}: ${NEED_TEXT[need]}${c.why ? ` (${c.why})` : ""}.`;
  if (loginExpired(need, s)) return `${head} Login expired. Next: connect it again.`;
  if (need === "company") return `${head} ${s.state === "none" ? "None connected." : s.state === "broken" ? "Only personal connected, its login expired." : "Only personal connected."} Next: ${f.make}${canConnect(c.channel, need) ? ", then connect it." : `; ${NOT_OPEN}.`}`;
  return `${head} None connected${canConnect(c.channel, need) ? ". Next: connect it." : `; ${NOT_OPEN}.`}`;
}

/** Where a plan's channels stand, all of them, each its line: the ones to
 *  do now first, then the ones that can't be connected here yet, then done
 *  and not-for-us. waits: only ones that can't be connected yet are left */
export function channelsShown(choices: readonly ChannelChoice[], accounts: readonly ChannelAccount[]): { lines: string[]; done: boolean; some: boolean; waits: boolean } {
  const rows = choices.map((c) => {
    const s = standing(c.channel, accounts);
    const need = needOn(c.channel, c.need);
    return { done: channelDone(need, s), waits: !loginExpired(need, s) && !canConnect(c.channel, need), no: need === "no", line: channelLine(c, s), some: s.state === "company" || s.state === "personal" };
  });
  const todo = rows.filter((r) => !r.done && !r.waits);
  const waiting = rows.filter((r) => !r.done && r.waits);
  return {
    lines: [...todo, ...waiting, ...rows.filter((r) => r.done)].map((r) => r.line),
    done: !todo.length && !waiting.length,
    some: rows.some((r) => r.some && !r.no),
    waits: !todo.length && waiting.length > 0
  };
}

/** Where a business type's default channels stand (DEFAULT_CHANNELS). One
 *  counts only while everyone can connect it, and not for a company whose
 *  first post (postedAt) was out before that day: it was done with what
 *  there was. The others are later steps. counts: how many count (0: any
 *  working account does); done: those that count are there */
export function defaultChannelsShown(choices: readonly ChannelChoice[], accounts: readonly ChannelAccount[], postedAt?: string | null): { counts: number; done: boolean; lines: string[]; later: string[] } {
  const rows = choices.map((c) => {
    const s = standing(c.channel, accounts);
    const open = canConnect(c.channel, c.need);
    const since = openSince(networkOf(c.channel, c.need));
    const counts = open && !(since && postedAt && postedAt < since);
    const done = channelDone(c.need, s);
    const later = !counts && !done && !loginExpired(c.need, s);
    const line = later ? `${CHANNEL_FACTS[c.channel].label}: ${[c.need === "company" ? "company profile" : "", open ? "later" : "once connecting opens here"].filter(Boolean).join(", ")}.` : channelLine(c, s);
    return { counts, done, later, line };
  });
  const later = rows.filter((r) => r.later).map((r) => r.line);
  return {
    counts: rows.filter((r) => r.counts).length,
    done: rows.every((r) => r.done || !r.counts),
    lines: [...rows.filter((r) => !r.done && !r.later).map((r) => r.line), ...rows.filter((r) => r.done).map((r) => r.line), ...later],
    later
  };
}

/** A plan's channels as the AI sends them (updateCompany setup, the socials
 *  item's channels): each once, from CHANNELS, with a need; or the error */
export function channelsChange(v: unknown, oneLine: (v: unknown, max: number) => string): { channels: ChannelChoice[] } | { error: string } {
  if (!Array.isArray(v)) return { error: `setup: socials' channels: a list of {channel, need, why} (need: ${NEEDS.join(", ")})` };
  if (v.length > CHANNELS_MAX) return { error: `setup: socials' channels: at most ${CHANNELS_MAX}, the most important first` };
  const out: ChannelChoice[] = [];
  for (const x of v) {
    const channel = x && typeof x === "object" ? (x as { channel?: unknown }).channel : undefined;
    const need = x && typeof x === "object" ? (x as { need?: unknown }).need : undefined;
    if (!isChannel(channel)) return { error: `setup: channel ${(JSON.stringify(typeof channel === "string" ? channel.slice(0, 40) : channel ?? null) ?? "null").slice(0, 60)} isn't one of ${CHANNELS.join(", ")}${channel === "gbp" || channel === "whatsapp" ? ` (${channel === "gbp" ? "google-business" : "whatsapp"} is an item of its own)` : ""}` };
    if (out.some((c) => c.channel === channel)) return { error: `setup: channel ${channel} twice` };
    if (!isNeed(need)) return { error: `setup: channel ${channel}: need is one of ${NEEDS.join(", ")}` };
    const why = oneLine((x as { why?: unknown }).why, CHANNEL_WHY_MAX);
    const n = needOn(channel, need);
    out.push(why ? { channel, need: n, why } : { channel, need: n });
  }
  return { channels: out };
}

/** A stored plan's channels, as far as they are still valid (lenient: a
 *  wrong one is left out) */
export function storedChannels(v: unknown, oneLine: (v: unknown, max: number) => string): ChannelChoice[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: ChannelChoice[] = [];
  for (const x of v) {
    if (!x || typeof x !== "object" || !isChannel(x.channel) || !isNeed(x.need) || out.some((c) => c.channel === x.channel)) continue;
    const why = oneLine(x.why, CHANNEL_WHY_MAX);
    out.push(why ? { channel: x.channel, need: needOn(x.channel, x.need), why } : { channel: x.channel, need: needOn(x.channel, x.need) });
  }
  return out.length ? out.slice(0, CHANNELS_MAX) : undefined;
}
