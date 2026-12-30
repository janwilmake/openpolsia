// The one interface every ad network's adapter implements (ads-google.ts,
// ads-meta.ts, ads-snap.ts, ads-microsoft.ts, ads-tiktok.ts). The core (ads.ts) knows nothing
// network-specific: it asks an adapter for an account, to create a
// campaign PAUSED, to switch it on or off, to remove it, and for its
// lifetime numbers. Money in millionths of the ACCOUNT's currency (budgets
// in, spend out); the core converts to and from the wallet's dollars
// (ads-fx.ts). New accounts are made in USD.
import type { Env } from "../../platform/types";
import { namesCompany } from "../../platform/brand";
import type { AdNetworkId } from "./ads-const";

/** An image document of the company (social-meta.ts docImage), read in its DO. */
export type AdsDocReader = (path: string) => { contentType: string; base64: string } | null;

export type AdsEnv = Pick<Env, "DB" | "BETTER_AUTH_SECRET"> & {
  /** In the company DO: its image documents read directly (elsewhere the DO is asked) */
  adsDocs?: AdsDocReader;
  /** Our own hosts' pages, served in-process (self-fetch.ts; the landing page check). Without it: fetch */
  adsPageFetch?: (request: Request) => Promise<Response>;
  /** How long a launch waits for a network's processing (default adProcessing.budgetMs; the tick: 0, one read) */
  adsPollMs?: number;
  /** Set by the admin API (ads-admin.ts): a network not open to founders yet can be tried there */
  adsAdmin?: true;
} &
  Partial<
    Pick<
      Env,
      | "FILES"
      | "COMPANY_DO"
      | "BETTER_AUTH_URL"
      | "RESEND_API_KEY"
      | "ADMIN_EMAILS"
      | "ADS"
      | "ADS_LIVE"
      | "ADS_KILL"
      | "ADS_SHARED_ACCOUNT_COMPANY"
      | "GOOGLE_ADS_SA_JSON"
      | "GOOGLE_ADS_LOGIN_CUSTOMER_ID"
      | "GOOGLE_ADS_CUSTOMER_ID"
      | "GOOGLE_ADS_PER_COMPANY"
      | "GOOGLE_ADS_API_VERSION"
      | "META_ADS_SYSTEM_TOKEN"
      | "META_ADS_ACCOUNT_ID"
      | "META_ADS_PAGE_ID"
      | "META_API_VERSION"
      | "META_ADS_APP_SECRET"
      | "SNAP_ADS_CLIENT_ID"
      | "SNAP_ADS_CLIENT_SECRET"
      | "SNAP_ADS_REFRESH_TOKEN"
      | "SNAP_ADS_ORG_ID"
      | "SNAP_ADS_PROFILE_ID"
      | "MSADS_DEVELOPER_TOKEN"
      | "MSADS_CLIENT_ID"
      | "MSADS_CLIENT_SECRET"
      | "MSADS_CUSTOMER_ID"
      | "MSADS_ACCOUNT_ID"
      | "MSADS_REFRESH_TOKEN"
      | "TIKTOK_ADS_APP_ID"
      | "TIKTOK_ADS_APP_SECRET"
      | "TIKTOK_ADS_BC_ID"
      | "TIKTOK_ADS_INDUSTRY_ID"
      | "TIKTOK_ADS_OPEN"
    >
  >;

/** Real ads run (campaigns are switched on at the networks) */
export const adsLive = (env: AdsEnv) => env.ADS_LIVE === "1" || env.ADS_LIVE === "true";
/** The kill switch: nothing is launched or switched on, and the cron switches every campaign off */
export const adsKilled = (env: AdsEnv) => env.ADS_KILL === "1" || env.ADS_KILL === "true";

/** What the founder approved (ad_campaign.spec). */
export interface AdSpec {
  /** Only "traffic" for now: clicks to the landing page */
  objective: "traffic";
  /** ISO 3166-1 alpha-2, upper case */
  countries: string[];
  landingUrl: string;
  /** Short lines: Google's headlines (30 characters), Meta's and Snap's headline (the first) */
  headlines: string[];
  /** Longer lines: Google's descriptions (90), Meta's primary text (the first) */
  descriptions: string[];
  /** Google search: what people search for */
  keywords: string[];
  /** Legacy (one image): the first of images */
  image?: string;
  imageSha256?: string;
  /** Company files (JPEG or PNG), each with its bytes' SHA-256 when drafted
   *  (a file changed since isn't launched). Meta: one ad per image (2 to 3
   *  variations); Google Performance Max: landscape and square; Snap: the first */
  images?: AdImageRef[];
  /** Company files (MP4 or MOV), each with its bytes' SHA-256 when drafted,
   *  instead of images: Meta one ad per video (1 to 3), Snap and TikTok the one */
  videos?: AdVideoRef[];
  /** Google Performance Max: the square logo */
  logo?: AdImageRef;
  /** The network's AI picks the audience and placements: Google Performance
   *  Max, Meta Advantage+ audience. Off: Google Search on the keywords, Meta
   *  by countries and ages only */
  automated?: boolean;
  /** Google Performance Max: 1 to 5 lines of up to 90 characters */
  longHeadlines?: string[];
  /** Google Performance Max: the business's name on the ad (25 characters) */
  businessName?: string;
  /** The business the ads are for (DSA "on whose behalf"), from the company's identity */
  advertiser: string;
  /** Lowest age to show to (18 or more) */
  ageMin: number;
  /** A job, housing or credit ad (all adults, 18+) */
  category?: "job" | "housing" | "credit";
}

export interface AdImageRef {
  path: string;
  sha256: string;
  width?: number;
  height?: number;
}

/** A video as drafted (and approved): its bytes' SHA-256, size, length and picture as shown */
export interface AdVideoRef {
  path: string;
  sha256: string;
  size: number;
  seconds: number;
  width: number;
  height: number;
}

export interface AdAccountRow {
  company_id: string;
  network: AdNetworkId;
  external_id: string;
  shared: number;
  currency: string;
  status: string;
}

/** The network's own ids of one campaign's objects. */
export type AdExt = Record<string, string>;

export interface AdStats {
  /** The network's cost, lifetime, in millionths of the account's currency */
  spendMicros: number;
  impressions: number;
  clicks: number;
  conversions: number;
}

export interface AdCampaignInput {
  /** Our campaign id (names and tags at the network) */
  id: string;
  name: string;
  companySlug: string;
  spec: AdSpec;
  /** At the network, per day and in total (millionths of the account's currency, our fee not in it) */
  dailyBudgetMicros: number;
  totalBudgetMicros: number;
  startDate: string | null;
  endDate: string | null;
}

export interface AdImage {
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string;
  name: string;
}

/** An approved video, for the network: never the whole file in memory. */
export interface AdVideo {
  name: string;
  contentType: string;
  size: number;
  /** The file in order, in parts of at most partBytes; the last part comes
   *  only when every byte is the approved one (else it throws) */
  parts(partBytes: number): AsyncGenerator<Uint8Array<ArrayBuffer>>;
  /** A link the network fetches the file from (signed, an hour), once the
   *  whole file was read and is still the approved one */
  link(): Promise<string>;
}

/** The network hasn't finished processing an upload (a video): the launch
 *  goes on from where it stopped a few minutes later (adsTick). */
export class AdNotReady extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdNotReady";
  }
}

/** The network refused an upload (it couldn't process the video): its own
 *  words. The upload is deleted there where it can be, nothing waits on it. */
export class AdRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdRefused";
  }
}

/** Polling a network's processing: the waits between reads (ms), at most
 *  budgetMs in one launch (env.adsPollMs: less, in the tick); tests make them 0 */
export const adProcessing = {
  waits: [2000, 3000, 5000, 5000, 10_000, 10_000, 15_000],
  budgetMs: 60_000,
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
};
/** Read until done(answer) says it is ready (true), refused (a string: the network's words: AdRefused) or not yet (false: AdNotReady once the budget is used). */
export async function waitProcessed<T>(read: () => Promise<T>, done: (x: T) => boolean | string, notReady: string, budgetMs = adProcessing.budgetMs): Promise<T> {
  let left = budgetMs;
  for (let i = 0; ; i++) {
    const x = await read();
    const d = done(x);
    if (typeof d === "string") throw new AdRefused(d);
    if (d) return x;
    const w = adProcessing.waits[Math.min(i, adProcessing.waits.length - 1)];
    if (w > left) throw new AdNotReady(notReady);
    await adProcessing.sleep(w);
    left -= w;
  }
}

/** What a network takes of a video (its published specs, Dec 2026) */
export interface VideoRules {
  /** Codecs it takes (the sample entry: avc1 is H.264); null: any */
  codecs: string[] | null;
  maxBytes: number;
  minSeconds: number;
  maxSeconds: number;
  /** Width / height it takes: ranges from min to max (1% off allowed at their ends, Meta's tolerance) */
  shapes: { name: string; min: number; max: number }[];
  /** Least width and height */
  minWidth: number;
  minHeight: number;
}

export interface AdNetwork {
  id: AdNetworkId;
  label: string;
  /** Why it can't be used now (keys missing, approval pending), or null */
  unavailable(env: AdsEnv): string | null;
  /** Why this company can't use it now (an account of its own isn't possible yet), or null */
  unavailableFor?(env: AdsEnv, companyId: string): string | null;
  /** Why its campaigns may only be made paused now, whatever ADS_LIVE says (not open yet), or null */
  pausedOnly?(env: AdsEnv): string | null;
  /** Its ad accounts spend only what we transfer to them first (ad_transfer keeps that and the spend) */
  prepaid?: true;
  /** What it shows, for the founder (DSA name, what's pending) */
  notes(env: AdsEnv): string[];
  /** The company's account: the existing one, or a new one (a client
   *  account, an ad account), or our shared account */
  account(env: AdsEnv, company: { id: string; slug: string; name: string; advertiser: string; country: string }): Promise<{ externalId: string; shared: boolean; currency: string }>;
  /** The campaign and what it needs, every object PAUSED. Steps done before
   *  (in ext) are skipped; save is called after each step, so a retry goes
   *  on where it stopped. Answers notes for the founder (e.g. "no ad: the
   *  Public Profile is pending"). A video the network is still processing
   *  throws AdNotReady (its upload saved in ext first). */
  create(
    env: AdsEnv,
    account: AdAccountRow,
    c: AdCampaignInput,
    ext: AdExt,
    save: (ext: AdExt) => Promise<void>,
    image: (ref?: AdImageRef) => Promise<AdImage | null>,
    video: (ref: AdVideoRef) => Promise<AdVideo>
  ): Promise<{ ext: AdExt; notes: string[] }>;
  /** Videos it takes (Meta, Snapchat, TikTok), checked at the draft */
  video?: VideoRules;
  /** The network checks the campaign without making anything (Google's
   *  validateOnly): null when it would be accepted, else its words why */
  validate?(env: AdsEnv, account: AdAccountRow, c: AdCampaignInput, image: (ref?: AdImageRef) => Promise<AdImage | null>): Promise<string | null>;
  /** Switch it on (it runs and spends) or off */
  setStatus(env: AdsEnv, account: AdAccountRow, ext: AdExt, on: boolean): Promise<void>;
  /** Remove it at the network (a closed campaign; the numbers stay) */
  remove(env: AdsEnv, account: AdAccountRow, ext: AdExt): Promise<void>;
  stats(env: AdsEnv, account: AdAccountRow, ext: AdExt): Promise<AdStats>;
  /** The network's review of the ad (ext.ad): rejected (disapproved) or not, and its words why */
  review?(env: AdsEnv, account: AdAccountRow, ext: AdExt): Promise<{ rejected: boolean; reason?: string }>;
  /** Read only (admin network-state): the campaign's (and its ad's) status at the network as the network says it,
   *  e.g. after a stop, to see it is paused or removed there */
  state?(env: AdsEnv, account: AdAccountRow, ext: AdExt): Promise<Record<string, unknown>>;
}

/** Our shared accounts carry one advertiser's ads only (the networks'
 *  rules): the company named in ADS_SHARED_ACCOUNT_COMPANY, ours. */
export const sharedAccountFor = (env: AdsEnv, companyId: string) => namesCompany(env.ADS_SHARED_ACCOUNT_COMPANY || "", companyId);

/** A network's answer that wasn't OK, with its words for the logs. */
export class AdNetworkError extends Error {
  constructor(
    public network: string,
    public status: number,
    message: string,
    /** Google Ads' error codes ("customerError.CREATION_DENIED_INELIGIBLE_MCC"), when it gave any */
    public codes: string[] = []
  ) {
    super(`${network}: ${message}`.slice(0, 600));
  }
}

/** A JSON call with a timeout; a non-2xx answer throws AdNetworkError with
 *  the network's own message (never the request's headers). */
export async function adFetch(network: string, url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<any> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 30_000) });
  const text = await res.text();
  let j: any = null;
  try {
    j = text ? JSON.parse(text) : null;
  } catch {}
  if (!res.ok) {
    const msg =
      j?.error?.details?.[0]?.errors?.[0]?.message ||
      j?.error?.error_user_msg ||
      j?.error?.message ||
      j?.debug_message ||
      j?.display_message ||
      j?.message ||
      text.slice(0, 300) ||
      String(res.status);
    const details: any[] = Array.isArray(j?.error?.details) ? j.error.details : [];
    const codes = details.flatMap((d) => (Array.isArray(d?.errors) ? d.errors : [])).flatMap((x: any) => Object.entries(x?.errorCode || {}).map(([k, v]) => `${k}.${v}`));
    throw new AdNetworkError(network, res.status, String(msg), codes);
  }
  return j;
}

/** Micros from a network's decimal amount (a string or number). */
export const microsOfAmount = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1_000_000) : 0;
};

/** A PNG's or JPEG's size in pixels from its header, or null. */
export function imageSize(b: Uint8Array): { width: number; height: number } | null {
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return { width: v.getUint32(16), height: v.getUint32(20) };
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const m = b[i + 1];
      // Start of frame (not DHT 0xC4, JPG 0xC8, DAC 0xCC): height, then width
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: (b[i + 7] << 8) | b[i + 8], height: (b[i + 5] << 8) | b[i + 6] };
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
        i += 2;
        continue;
      }
      i += 2 + ((b[i + 2] << 8) | b[i + 3]);
    }
  }
  return null;
}

/** An image's shape for the networks: landscape 1.91:1, square 1:1, portrait 4:5 or 9:16 (2% off allowed). */
export function imageShape(w?: number, h?: number): "landscape" | "square" | "portrait" | "story" | null {
  if (!w || !h) return null;
  const r = w / h;
  const near = (x: number) => Math.abs(r - x) / x <= 0.02;
  return near(1.91) ? "landscape" : near(1) ? "square" : near(0.8) ? "portrait" : near(9 / 16) ? "story" : null;
}

/** Meta: one ad per variation (the most of headlines, texts and images, at most 3). A spec drafted
 *  before variations (no automated: up to 5 headlines and texts, "the first shows") is one ad, as approved */
export const metaVariations = (s: Pick<AdSpec, "headlines" | "descriptions" | "images" | "videos" | "automated">) =>
  s.automated === undefined ? 1 : Math.min(3, Math.max(1, s.headlines.length, s.descriptions.length, s.images?.length || 0, s.videos?.length || 0));
