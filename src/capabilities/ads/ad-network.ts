// The one interface every ad network's adapter implements (ads-google.ts,
// ads-meta.ts, ads-snap.ts, ads-stubs.ts). The core (ads.ts) knows nothing
// network-specific: it asks an adapter for an account, to create a
// campaign PAUSED, to switch it on or off, to remove it, and for its
// lifetime numbers. Money in millionths of the ACCOUNT's currency (budgets
// in, spend out); the core converts to and from the wallet's dollars
// (ads-fx.ts). New accounts are made in USD.
import type { Env } from "../../platform/types";
import type { AdNetworkId } from "./ads-const";

/** An image document of the company (social-meta.ts docImage), read in its DO. */
export type AdsDocReader = (path: string) => { contentType: string; base64: string } | null;

export type AdsEnv = Pick<Env, "DB" | "BETTER_AUTH_SECRET"> & {
  /** In the company DO: its image documents read directly (elsewhere the DO is asked) */
  adsDocs?: AdsDocReader;
  /** Our own hosts' pages, served in-process (self-fetch.ts; the landing page check). Without it: fetch */
  adsPageFetch?: (request: Request) => Promise<Response>;
} &
  Partial<
    Pick<
      Env,
      | "FILES"
      | "COMPANY_DO"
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
    >
  >;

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
  /** A company file (JPEG or PNG) for Meta and Snap */
  image?: string;
  /** Its bytes' SHA-256 when drafted: a file changed since isn't launched */
  imageSha256?: string;
  /** The business the ads are for (DSA "on whose behalf"), from the company's identity */
  advertiser: string;
  /** Lowest age to show to (18 or more) */
  ageMin: number;
  /** A job, housing or credit ad (all adults, 18+) */
  category?: "job" | "housing" | "credit";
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

export interface AdNetwork {
  id: AdNetworkId;
  label: string;
  /** Why it can't be used now (keys missing, approval pending), or null */
  unavailable(env: AdsEnv): string | null;
  /** Why this company can't use it now (an account of its own isn't possible yet), or null */
  unavailableFor?(env: AdsEnv, companyId: string): string | null;
  /** What it shows, for the founder (DSA name, what's pending) */
  notes(env: AdsEnv): string[];
  /** The company's account: the existing one, or a new one (a client
   *  account, an ad account), or our shared account */
  account(env: AdsEnv, company: { id: string; slug: string; name: string; advertiser: string; country: string }): Promise<{ externalId: string; shared: boolean; currency: string }>;
  /** The campaign and what it needs, every object PAUSED. Steps done before
   *  (in ext) are skipped; save is called after each step, so a retry goes
   *  on where it stopped. Answers notes for the founder (e.g. "no ad: the
   *  Public Profile is pending"). */
  create(env: AdsEnv, account: AdAccountRow, c: AdCampaignInput, ext: AdExt, save: (ext: AdExt) => Promise<void>, image: () => Promise<AdImage | null>): Promise<{ ext: AdExt; notes: string[] }>;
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
export const sharedAccountFor = (env: AdsEnv, companyId: string) => !!env.ADS_SHARED_ACCOUNT_COMPANY && env.ADS_SHARED_ACCOUNT_COMPANY.trim() === companyId;

/** A network's answer that wasn't OK, with its words for the logs. */
export class AdNetworkError extends Error {
  constructor(
    public network: string,
    public status: number,
    message: string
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
    throw new AdNetworkError(network, res.status, String(msg));
  }
  return j;
}

/** Micros from a network's decimal amount (a string or number). */
export const microsOfAmount = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1_000_000) : 0;
};
