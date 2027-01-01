// First-party paid ads (Firmkit company files: research/ads.md, research/ads-build.md): the
// founder's AI runs ads for the company on OUR ad accounts (Wilmake B.V.
// resells an "ad management service"); the founder never signs up at an
// ad network. Network-agnostic; each network is an adapter (ad-network.ts).
//
// A campaign's life (ad_campaign, migration 0081):
// - draft: the AI writes it (network, countries, texts, keywords, image,
//   landing URL, daily budget at the network, total cap with our fee).
// - proposed: a card for the founder (adCampaign propose), approved only by
//   their click on a confirm link (stripe-approval-link.ts): it approves
//   exactly what the card says (spec_hash).
// - approved, then launched at once (the card's action; adCampaign launch
//   retries): the total cap is RESERVED from the
//   founder's balance first (ads-balance.ts payCampaign: all or nothing,
//   only when the balance covers it), then the
//   account and the campaign are made at the network, every object PAUSED.
//   With ADS_LIVE on (and no kill switch, and the balance cleared: none of
//   least ADS.holdDays old) it is switched on: active. Otherwise it stays
//   paused ("waiting") and goes live when Firmkit enables ads and the
//   founder's AI resumes it.
// - Every 15 minutes (adsTick): each open campaign's lifetime numbers read
//   from the network; what it used of the reservation (the network's cost
//   plus our fee, never more than reserved) kept on the row. Stopped at the
//   cap (ADS.capMarginHours early: networks report late) or the end date;
//   paused when a payment for the balance is disputed, when the kill switch (ADS_KILL) is on, or when
//   ADS_LIVE is off. What the network spent past the reservation is ours
//   (overage_micros), never the founder's.
// - stopped: switched off at the network; ADS.settleDays later (at once
//   when it never ran) closed: the unused reservation goes back to the
//   founder's balance and the campaign is removed at the network.
// The first test campaigns reserved from the wallet directly (funding
// "wallet"); new ones go through the ads ledger (funding "balance").
import { requireDpa, type SubprocessorId } from "../../platform/subprocessors";
import { billingState } from "../payments/billing-cycle";
import type { Env } from "../../platform/types";
import { getPlan, passesGate } from "../../platform/plan";
import { CARD_GATE } from "../../platform/pricing";
import { reserveDailyLimit, reserveDailyCap } from "../../platform/caps";
import { brandOf } from "../../platform/brand";
import { sha256Hex } from "../../platform/encode";
import { getIdentity } from "../../platform/company-identity";
import { SITES_DOMAINS } from "../../platform/hosts";
import { sendPlatformEmail } from "../email/mail";
import { FilesError, MAX_FILE_BYTES, ScopedFiles } from "../files/files";
import { mediaLink } from "../social/social-meta";
import { mp4Details } from "../social/social-youtube";
import { chargeWallet, MICROS, money } from "../payments/wallet";
import { balanceCleared, balanceOf, adProfile, payCampaign, releaseToBalance, returnUnused, sweepUnused, markEnded, type BalanceEnv } from "./ads-balance";
import { ADS, ADS_FEE_BPS, ADS_PAYOR, ADS_SELLER, AD_NETWORKS, AD_NETWORK_LABEL, AD_OVERSPEND_X, AD_STRIKES, AD_STRIKE_DAYS, type AdNetworkId } from "./ads-const";
import { banPerson, bannedReason, founderStanding, holdOf, linkedUsers, placeHold, recordKey, recordStrike, standingView, strikesSince } from "./ads-risk";
import { alertOwner } from "../../platform/owner-alert";
import type { AdAccountRow, AdCampaignInput, AdExt, AdImage, AdImageRef, AdNetwork, AdSpec, AdStats, AdsEnv, AdVideo, AdVideoRef } from "./ad-network";
import { AdNotReady, AdRefused, adsKilled, adsLive, imageShape, imageSize, metaVariations, sharedAccountFor } from "./ad-network";
import { googleAds } from "./ads-google";
import { metaAds } from "./ads-meta";
import { snapAds } from "./ads-snap";
import { cutOffTransfers, tiktokAds, TIKTOK_AGE_MINS, TIKTOK_MIN } from "./ads-tiktok";
import { approvalFor, clickedApproval, sendApprovalEmail, GOOGLE_THIRD_PARTY_GUIDE } from "./ads-approval";
import { campaignsForKeys, NOTICE, noticeHostOf, noticeHostsOf, noticeKeys, siteKeyOfUrl, tellNotice, type NoticeRow, type SiteKeyCache } from "./ads-notice";
import { checkLanding, landingOf, landingsDue, ourSite } from "./ads-landing";
import { kycOf, screenFounder } from "./ads-kyc";
import { microsoftAds } from "./ads-microsoft";
import { usdPerUnit } from "./ads-fx";
import { companyDo } from "../../platform/company-region";

export const NETWORKS: Record<AdNetworkId, AdNetwork> = { google: googleAds, meta: metaAds, snapchat: snapAds, microsoft: microsoftAds, tiktok: tiktokAds };

const DAY_MS = 86_400_000;
/** How long a launch waits for a network to process a video before it gives up */
const ADS_VIDEO_WAIT_HOURS = 6;
/** The tick's time for launches waiting on a video (each one read of the network's processing) */
const ADS_VIDEO_TICK_MS = 60_000;
const nowIso = (now = Date.now()) => new Date(now).toISOString();
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const CENT_MICROS = MICROS / 100;

/** May this company use ads (the ADS flag: "1", or a list of company ids or slugs)? */
export function adsOpenFor(env: AdsEnv, company: { id: string; slug?: string | null }): boolean {
  const v = String(env.ADS || "").trim();
  if (v === "1" || v === "true") return true;
  if (!v) return false;
  const list = new Set(v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  return list.has(company.id.toLowerCase()) || (!!company.slug && list.has(company.slug.toLowerCase()));
}

export type CampaignStatus = "draft" | "proposed" | "approved" | "launching" | "active" | "paused" | "stopped" | "closed";
export interface CampaignRow {
  id: string;
  company_id: string;
  user_id: string | null;
  network: AdNetworkId;
  name: string;
  status: CampaignStatus;
  pause_reason: string | null;
  spec: string;
  spec_hash: string;
  daily_budget_cents: number;
  total_cap_cents: number;
  fee_bps: number;
  start_date: string | null;
  end_date: string | null;
  card_id: string | null;
  ext: string;
  live: number;
  reserved_micros: number;
  spent_micros: number;
  charged_micros: number;
  overage_micros: number;
  impressions: number;
  clicks: number;
  conversions: number;
  last_error: string | null;
  funding: "wallet" | "balance";
  invoiced_micros: number;
  spend_day: string | null;
  spend_day_start_micros: number;
  reviewed_at: string | null;
  synced_at: string | null;
  approved_at: string | null;
  approved_by: string | null;
  numbers_at: string | null;
  launched_at: string | null;
  stopped_at: string | null;
  closed_at: string | null;
  created_at: string;
  updated_at: string;
}

const OPEN = `('launching', 'active', 'paused', 'stopped')`;

export async function getCampaign(db: D1Database, companyId: string, id: string): Promise<CampaignRow | null> {
  return db.prepare(`SELECT * FROM ad_campaign WHERE id = ? AND company_id = ?`).bind(String(id || ""), companyId).first<CampaignRow>();
}

async function setRow(db: D1Database, id: string, sets: Record<string, unknown>, whereStatus?: string[], now = Date.now()): Promise<boolean> {
  const keys = Object.keys(sets);
  const cond = whereStatus?.length ? ` AND status IN (${whereStatus.map(() => "?").join(", ")})` : "";
  const r = await db
    .prepare(`UPDATE ad_campaign SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?${cond}`)
    .bind(...keys.map((k) => sets[k] ?? null), nowIso(now), id, ...(whereStatus || []))
    .run();
  return !!r.meta?.changes;
}

const parse = <T>(s: string | null | undefined, fallback: T): T => {
  try {
    return s ? (JSON.parse(s) as T) : fallback;
  } catch {
    return fallback;
  }
};
/** The spec as stored; one legacy image (image, imageSha256) read as images. */
const specOf = (row: CampaignRow): AdSpec => {
  const s = parse<AdSpec>(row.spec, {} as AdSpec);
  return s.image && !s.images ? { ...s, images: [{ path: s.image, sha256: s.imageSha256 || "" }] } : s;
};
/** Google Performance Max, Meta Advantage+ (or Search, manual audience) */
export const formatOf = (network: AdNetworkId, s: Pick<AdSpec, "automated">) =>
  network === "google" ? (s.automated ? "Performance Max" : "Search") : network === "meta" ? (s.automated ? "Advantage+ audience" : "manual audience") : null;
/** Off is what must be true at the network (approved: a launch that failed while it was switched on) */
const WANTS_OFF = new Set<string>(["approved", "paused", "stopped"]);
const extOf = (row: CampaignRow) => parse<AdExt>(row.ext, {});

/** The fee on a network cost (micros). */
export const withFee = (micros: number, feeBps: number) => Math.round(micros * (1 + feeBps / 10_000));
/** A campaign's charge for a network cost: + our fee (no VAT: ads-balance.ts). */
export const gross = (row: { fee_bps: number }, micros: number) => Math.round(micros * (1 + row.fee_bps / 10_000));

// ---------- Reading ----------

/** A campaign as the AI and the founder see it. */
export function campaignView(row: CampaignRow) {
  const spec = specOf(row);
  const cost = row.spent_micros / MICROS;
  const charged = row.charged_micros / MICROS;
  const reserved = row.reserved_micros / MICROS;
  return {
    id: row.id,
    network: row.network,
    name: row.name,
    status: row.status,
    ...(row.pause_reason ? { pausedFor: PAUSE_TEXT[row.pause_reason] || row.pause_reason } : {}),
    dailyBudgetUsd: row.daily_budget_cents / 100,
    totalCapUsd: row.total_cap_cents / 100,
    feePercent: row.fee_bps / 100,
    ...(formatOf(row.network, spec) ? { format: formatOf(row.network, spec) } : {}),
    countries: spec.countries,
    landingUrl: spec.landingUrl,
    ...(row.start_date ? { startDate: row.start_date } : {}),
    ...(row.end_date ? { endDate: row.end_date } : {}),
    ...(row.card_id && row.status === "proposed" ? { card: row.card_id } : {}),
    ...(row.reserved_micros
      ? {
          money: {
            reservedUsd: round2(reserved),
            networkCostUsd: round2(cost),
            feeUsd: round2(Math.max(0, charged - Math.min(cost, charged))),
            chargedUsd: round2(charged),
            leftUsd: round2(Math.max(0, reserved - charged))
          }
        }
      : {}),
    ...(row.launched_at
      ? { results: { impressions: row.impressions, clicks: row.clicks, ctrPercent: row.impressions ? round2((row.clicks / row.impressions) * 100) : 0, conversions: row.conversions, costPerClickUsd: row.clicks ? round2(cost / row.clicks) : null } }
      : {}),
    ...(extOf(row).account ? { networkAccountId: extOf(row).account } : {}),
    ...(row.synced_at ? { numbersAt: row.synced_at.slice(0, 16).replace("T", " ") + " UTC" } : {}),
    ...(WANTS_OFF.has(row.status) && extOf(row).refused ? { stillOn: `${AD_NETWORK_LABEL[row.network]} hasn't switched it off yet: it may still run and spend, never past its cap for you. We try again every 15 minutes.` } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {})
  };
}
const round2 = (n: number) => Math.round(n * 100) / 100;
const PAUSE_TEXT: Record<string, string> = {
  founder: "paused by the founder",
  waiting: "made at the network and paused: ads go live once we enable them; then resume it",
  finishing: "its ad is being made at the network",
  cap: "its total cap was reached",
  wallet: "what was set aside for the company's ads went below zero: write to support",
  frozen: "the company's ads are frozen while a check runs",
  kill: "ads are switched off platform-wide for now",
  end: "its end date passed",
  start: "it starts on its start date",
  admin: "stopped by support",
  plan: "the owner has no saved card with a monthly top-up or auto-recharge",
  billing: "the founder's card was declined or the monthly spending limit was reached: pay or raise it on the billing page, then resume it",
  stale: "its numbers couldn't be read from the network for a while, so it was switched off; resume it",
  ended: "the ads service of the company ended",
  transfer: "the company changed owner",
  rejected: "the network rejected its ad: change it and propose a new campaign",
  overspend: `it spent more than ${AD_OVERSPEND_X}x its daily budget today; support checks it with the network`,
  strikes: `${AD_STRIKES} ads were rejected within ${AD_STRIKE_DAYS} days: every campaign waits for a person's review`,
  dispute: "a payment for the balance is disputed at the bank: every campaign waits for a person's review",
  fraud: "the bank warned of fraud on a payment for the balance: every campaign waits for a person's review",
  suspended: "a network suspended or warned this advertiser: every campaign waits for a person's review",
  banned: "ads aren't possible for this account",
  landing: "its landing page changed after approval: change it back, or propose a new campaign",
  notice: "someone reported the page it leads to: paused while we look at it",
  review: "every campaign waits for a person's review",
  launch: "it didn't launch within a day of the approval: its money went back to the balance; propose it again",
  video: "the network refused its video, or didn't finish processing it: export the video again and propose a new campaign"
};
/** Paused for these, only support resumes it (resumeCampaign by "admin") */
const ADMIN_ONLY_RESUME = new Set(["rejected", "overspend", "banned", "notice"]);
/** Our own reasons: a later pause (the founder's, an admin's) of a campaign paused for one keeps it */
const OUR_PAUSE = [...ADMIN_ONLY_RESUME, "landing", "dispute", "fraud", "suspended", "strikes", "review", "frozen", "kill", "ended"];
/** What the founder reads about spend when we pause their ads (a network may take a while, or refuse at first) */
const STOPPING_TEXT = "We told the network to switch them off; what they spend until they are off still counts.";
/** The networks' review of a running ad is read this often */
const REVIEW_EVERY_MS = 3600_000;

export async function listCampaigns(db: D1Database, companyId: string, all = false): Promise<CampaignRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM ad_campaign WHERE company_id = ? ${all ? "" : "AND (status != 'closed' OR closed_at > ?)"} ORDER BY created_at DESC LIMIT 50`)
    .bind(companyId, ...(all ? [] : [nowIso(Date.now() - 30 * DAY_MS)]))
    .all<CampaignRow>();
  return results ?? [];
}

/** Which networks can be used now (by this company), and why not. */
export function networksView(env: AdsEnv, companyId?: string) {
  return AD_NETWORKS.map((id) => {
    const n = NETWORKS[id];
    const why = n.unavailable(env) || (companyId ? n.unavailableFor?.(env, companyId) : null) || null;
    return { network: id, label: AD_NETWORK_LABEL[id], available: !why, ...(why ? { why } : {}), notes: n.notes(env) };
  });
}

/** The ads status of a company: networks, the switches, the fee, its campaigns. */
export async function adsStatus(env: AdsEnv, company: { id: string; slug: string }) {
  const owner = await env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(company.id).first<{ user_id: string }>();
  return {
    ...(owner ? { limits: standingView(await founderStanding(env, owner.user_id)) } : {}),
    open: adsOpenFor(env, company),
    live: adsLive(env),
    ...(adsKilled(env) ? { killSwitch: "on: no campaign runs for now" } : {}),
    feePercent: ADS_FEE_BPS / 100,
    paidBy: ADS_PAYOR,
    networks: networksView(env, company.id),
    campaigns: (await listCampaigns(env.DB, company.id)).map(campaignView),
    how: adsLive(env)
      ? "Draft a campaign (adCampaign draft), propose it (a card and a confirm link for the founder), and it launches once they confirm."
      : "Draft, propose and launch work; a launched campaign is made at the network and stays paused until we enable ads (then resume it)."
  };
}

// ---------- Drafting ----------

export interface DraftInput {
  network?: unknown;
  name?: unknown;
  countries?: unknown;
  landingUrl?: unknown;
  headlines?: unknown;
  descriptions?: unknown;
  keywords?: unknown;
  image?: unknown;
  images?: unknown;
  videos?: unknown;
  logo?: unknown;
  automated?: unknown;
  longHeadlines?: unknown;
  dailyBudgetUsd?: unknown;
  totalCapUsd?: unknown;
  startDate?: unknown;
  endDate?: unknown;
  ageMin?: unknown;
  category?: unknown;
  notRestricted?: unknown;
}

const line = (v: unknown, max: number) =>
  String(v ?? "")
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, max + 1);
const lines = (v: unknown, maxItems: number, maxLen: number) => (Array.isArray(v) ? v : []).slice(0, maxItems + 1).map((x) => line(x, maxLen)).filter(Boolean);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

type Rule = [number, number, number];
/** Per network: what its ads need of the texts. [min count, max count, max length]; images [min, max]; videos (instead of images) [min, max]. */
const TEXT_RULES: Record<AdNetworkId, { headlines: Rule; descriptions: Rule; keywords: Rule | null; images: [number, number]; videos: [number, number] }> = {
  google: { headlines: [3, 15, 30], descriptions: [2, 4, 90], keywords: [1, 50, 80], images: [0, 0], videos: [0, 0] },
  // One ad per variation: the i-th headline, text and image or video (the first where there are fewer)
  meta: { headlines: [1, 3, 40], descriptions: [1, 3, 500], keywords: null, images: [1, 3], videos: [1, 3] },
  snapchat: { headlines: [1, 1, 34], descriptions: [0, 1, 200], keywords: null, images: [1, 1], videos: [1, 1] },
  microsoft: { headlines: [3, 15, 30], descriptions: [2, 4, 90], keywords: [1, 50, 80], images: [0, 0], videos: [0, 0] },
  tiktok: { headlines: [1, 1, 100], descriptions: [0, 0, 100], keywords: null, images: [0, 0], videos: [1, 1] }
};
/** Google Performance Max: keywords are optional search themes; images landscape and square, a logo, long headlines */
const PMAX = { headlines: [3, 15, 30] as Rule, descriptions: [2, 5, 90] as Rule, keywords: [0, 25, 80] as Rule, images: [2, 10] as [number, number], longHeadlines: [1, 5, 90] as Rule, shortDescription: 60, businessName: 25 };
/** Meta's Advantage+ audience keeps a youngest age of at most this as a hard limit */
const ADVANTAGE_MAX_AGE_MIN = 25;
/** Least pixels per shape (Google's minimums; Meta and Snap take what they take) */
const MIN_PIXELS: Record<string, [number, number]> = { landscape: [600, 314], square: [300, 300], portrait: [480, 600], story: [540, 960] };

/** A new draft, or a draft changed (id). Checks everything a network
 *  needs, so a proposed card can be launched as it is. */
/** The company's own pages: its addresses on the apps domains (live apps,
 *  never a preview) and its own domains. Ads run on our shared accounts, so
 *  they land only there. */
export function ownLanding(host: string, slug: string, ownHosts: string[]): boolean {
  const h = host.toLowerCase();
  if (ownHosts.map((x) => x.toLowerCase()).includes(h)) return true;
  return SITES_DOMAINS.some((d) => h === `${slug}.${d}` || (h.endsWith(`--${slug}.${d}`) && !h.includes("--preview-")));
}

/** landing: the company's own hosts (the tools; ownLanding), or null: any https page (the admin's tests). */
/** Each network's sub-processor (subprocessors.ts) */
export const AD_PROCESSOR: Record<AdNetworkId, SubprocessorId> = { google: "google-ads", meta: "meta-ads", snapchat: "snap-ads", microsoft: "microsoft-ads", tiktok: "tiktok-ads" };
/** A company that holds customer data: a network without a DPA takes no new
 *  or resumed campaign of it (requireDpa). Running ones go on until stopped */
const adsDpa = (env: AdsEnv, companyId: string, network: AdNetworkId) => requireDpa(env.DB, companyId, AD_PROCESSOR[network]);

export async function draftCampaign(env: AdsEnv, company: { id: string; slug: string }, input: DraftInput, id?: string, now = Date.now(), landing: string[] | null = null): Promise<{ ok: true; row: CampaignRow } | { ok: false; error: string }> {
  const db = env.DB;
  let before: CampaignRow | null = null;
  if (id) {
    before = await getCampaign(db, company.id, id);
    if (!before) return { ok: false, error: "No such campaign of this company (adsStatus lists them)." };
    if (before.status !== "draft" && before.status !== "proposed") return { ok: false, error: `It is ${before.status}: only a draft or a proposed campaign changes (a new proposal then).` };
  }
  const prev = before ? specOf(before) : null;
  const pick = <T>(v: unknown, old: T): unknown => (v === undefined ? old : v);
  const network = String(pick(input.network, before?.network) || "") as AdNetworkId;
  if (!(AD_NETWORKS as readonly string[]).includes(network)) return { ok: false, error: `network: one of ${AD_NETWORKS.join(", ")} (adsStatus shows which are available).` };
  const why = NETWORKS[network].unavailable(env) || NETWORKS[network].unavailableFor?.(env, company.id);
  if (why) return { ok: false, error: `${AD_NETWORK_LABEL[network]} isn't available: ${why}` };
  const noDpa = await adsDpa(env, company.id, network);
  if (noDpa) return { ok: false, error: noDpa };
  if (pick(input.notRestricted, before ? true : undefined) !== true) {
    return {
      ok: false,
      error:
        "notRestricted: true, once you checked that the ad isn't for anything we don't run: political or social-issue ads (anywhere), gambling, medicines and medical devices, health or weight-loss claims, financial products, credit and crypto, tobacco, e-cigarettes, alcohol, weapons, adult content, dating and escort. Not sure: ask the founder; if it is, don't make the ad."
    };
  }
  const name = line(pick(input.name, before?.name), 80);
  if (!name || name.length > 80) return { ok: false, error: "name: up to 80 characters." };
  const countries = [...new Set(((Array.isArray(pick(input.countries, prev?.countries)) ? pick(input.countries, prev?.countries) : []) as unknown[]).map((c) => String(c).trim().toUpperCase()))];
  if (!countries.length || countries.length > 25 || countries.some((c) => !/^[A-Z]{2}$/.test(c))) return { ok: false, error: "countries: 1 to 25 two-letter country codes (like NL, US)." };
  const landingUrl = line(pick(input.landingUrl, prev?.landingUrl), 500);
  let url: URL | null = null;
  try {
    url = new URL(landingUrl);
  } catch {}
  if (!url || url.protocol !== "https:" || url.username || url.password || landingUrl.length > 500) return { ok: false, error: "landingUrl: an https address, up to 500 characters (the company's site or a page of it)." };
  if (landing && !ownLanding(url.hostname, company.slug, landing) && !ourSite(env, company.id, url.hostname)) return { ok: false, error: "landingUrl: a page of the company's own site (its address here or its own domain: setupDomain address)." };
  const daily = Math.round(Number(pick(input.dailyBudgetUsd, before ? before.daily_budget_cents / 100 : undefined)) * 100);
  const total = Math.round(Number(pick(input.totalCapUsd, before ? before.total_cap_cents / 100 : undefined)) * 100);
  if (!Number.isFinite(daily) || daily < ADS.minDailyUsd * 100 || daily > ADS.maxDailyUsd * 100) return { ok: false, error: `dailyBudgetUsd: what the network may spend a day, ${ADS.minDailyUsd} to ${ADS.maxDailyUsd} (you pay network spend + ${ADS_FEE_BPS / 100}%).` };
  if (!Number.isFinite(total) || total < ADS.minTotalUsd * 100 || total > ADS.maxTotalUsd * 100) return { ok: false, error: `totalCapUsd: the most this campaign costs in total (our fee included), set aside from the founder's balance, ${ADS.minTotalUsd} to ${ADS.maxTotalUsd}.` };
  if (total < withFee(daily, ADS_FEE_BPS)) return { ok: false, error: "totalCapUsd must cover at least one day: the daily budget plus our fee." };
  // Snapchat's lifetime spend cap is at least $20 at the network (our fee on top)
  if (network === "snapchat" && total < withFee(2000, ADS_FEE_BPS)) return { ok: false, error: `totalCapUsd: at least ${money(withFee(2000, ADS_FEE_BPS) / 100)} on Snapchat ($20 at the network, the least Snapchat takes, plus our fee).` };
  if (network === "tiktok" && (daily < TIKTOK_MIN.daily * 100 || total < withFee(TIKTOK_MIN.total * 100, ADS_FEE_BPS)))
    return { ok: false, error: `dailyBudgetUsd: at least ${TIKTOK_MIN.daily} on TikTok, and totalCapUsd at least ${money(withFee(TIKTOK_MIN.total, ADS_FEE_BPS))} ($${TIKTOK_MIN.total} at the network, the least TikTok takes, plus our fee).` };
  // A job, housing or credit ad reaches all adults: 18+, no other age limit (Firmkit company files: research/ads-legal.md)
  const cat = String(pick(input.category, prev?.category) || "");
  const category = ["job", "housing", "credit"].includes(cat) ? (cat as "job" | "housing" | "credit") : undefined;
  const ageMin = category ? 18 : Math.max(18, Math.min(65, Math.floor(Number(pick(input.ageMin, prev?.ageMin ?? 18)) || 18)));
  if (network === "tiktok" && !TIKTOK_AGE_MINS.includes(ageMin)) return { ok: false, error: `ageMin: ${TIKTOK_AGE_MINS.join(", ")} on TikTok (its age groups), not ${ageMin}.` };
  // The network's AI picks the audience (Google Performance Max, Meta Advantage+): the default for small budgets
  let automated: boolean | undefined;
  if (network === "google" || network === "meta") {
    const asked = pick(input.automated, prev?.automated);
    automated = typeof asked === "boolean" ? asked : daily <= ADS.automatedMaxDailyUsd * 100 && (network !== "meta" || ageMin <= ADVANTAGE_MAX_AGE_MIN);
    if (automated && network === "meta" && ageMin > ADVANTAGE_MAX_AGE_MIN) return { ok: false, error: `ageMin: Meta's Advantage+ audience keeps a youngest age of ${ADVANTAGE_MAX_AGE_MIN} at most; for an older audience, automated: false.` };
  }
  const pmax = network === "google" && automated === true;
  // Videos, instead of images: Meta, Snapchat and TikTok. Images given drop the videos drafted before, and the other way round
  const imagesGiven = input.image !== undefined || input.images !== undefined;
  const videoPaths = [...new Set(input.videos !== undefined ? lines(input.videos, 10, 300) : imagesGiven ? [] : (prev?.videos || []).map((v) => v.path))];
  if (videoPaths.length && !TEXT_RULES[network].videos[1]) return { ok: false, error: `videos: ${NETWORKS.tiktok.unavailable(env) ? "Meta and Snapchat" : "Meta, Snapchat and TikTok"} only; ${AD_NETWORK_LABEL[network]} takes ${network === "google" ? "images (Performance Max) or keywords (Search)" : network === "microsoft" ? "keywords" : "no video from here yet"}.` };
  if (pmax && !input.image && !(Array.isArray(input.images) && input.images.length) && !prev?.images?.length) {
    return { ok: false, error: `Google Performance Max (the default up to $${ADS.automatedMaxDailyUsd} a day: Google's AI picks who sees it) needs images: a landscape (1.91:1, 1200x628) and a square (1:1, 1200x1200), a square logo, and 1 to 5 long headlines (90 characters). Or automated: false for a Search campaign on keywords, no images.` };
  }
  const r = pmax ? PMAX : TEXT_RULES[network];
  const headlines = lines(pick(input.headlines, prev?.headlines), r.headlines[1], r.headlines[2]);
  const descriptions = lines(pick(input.descriptions, prev?.descriptions), r.descriptions[1], r.descriptions[2]);
  const keywords = r.keywords ? lines(pick(input.keywords, prev?.keywords), r.keywords[1], r.keywords[2]) : [];
  const longHeadlines = pmax ? lines(pick(input.longHeadlines, prev?.longHeadlines), PMAX.longHeadlines[1], PMAX.longHeadlines[2]) : [];
  const count = (list: string[], [min, max, len]: Rule, what: string) =>
    list.length < min || list.length > max || list.some((s) => s.length > len) ? `${what}: ${min === max ? min : `${min} to ${max}`} lines of at most ${len} characters for ${pmax ? "Google Performance Max" : AD_NETWORK_LABEL[network]}.` : null;
  const bad =
    count(headlines, r.headlines, "headlines") ||
    count(descriptions, r.descriptions, "descriptions") ||
    (pmax && !descriptions.some((d) => d.length <= PMAX.shortDescription) ? `descriptions: one of at most ${PMAX.shortDescription} characters for Google Performance Max.` : null) ||
    (pmax ? count(longHeadlines, PMAX.longHeadlines, "longHeadlines") : null) ||
    (r.keywords && (keywords.length < r.keywords[0] || keywords.length > r.keywords[1] || keywords.some((k) => k.length > r.keywords![2]))
      ? pmax
        ? `keywords: at most ${PMAX.keywords[1]} search themes (${PMAX.keywords[2]} characters each) for Performance Max.`
        : "keywords: 1 to 50 search terms (at most 80 characters each) people type when they look for this."
      : null);
  if (bad) return { ok: false, error: bad };
  // Images: the paths given (image: one, the legacy field), each read, hashed and measured
  const paths = [...new Set([...(imagesGiven || input.videos !== undefined ? [] : (prev?.images || []).map((i) => i.path)), ...(input.image ? [line(input.image, 300)] : []), ...lines(input.images, 20, 300)].filter(Boolean))];
  if (paths.length && videoPaths.length) return { ok: false, error: "images or videos, not both: one ad per image or per video." };
  const [minImages, maxImages] = videoPaths.length ? [0, 0] : pmax ? PMAX.images : TEXT_RULES[network].images;
  const what = pmax
    ? "a landscape (1.91:1, 1200x628) and a square (1:1, 1200x1200) image, up to 10, for Google Performance Max (or automated: false for a Search campaign on keywords, no images)"
    : network === "snapchat"
      ? "one portrait image (1080x1920) for Snapchat, or one video (videos)"
      : network === "meta"
        ? "1 to 3 images for Meta, one ad each (1080x1080 square, 1080x1350 portrait or 1200x628), or 1 to 3 videos (videos)"
        : `none for ${AD_NETWORK_LABEL[network]}`;
  if (paths.length < minImages || paths.length > maxImages) return { ok: false, error: `images: ${what}. JPEG or PNG in the company's files (listFiles; uploadLink to add one).` };
  const [, maxVideos] = TEXT_RULES[network].videos;
  if (network === "tiktok" && !videoPaths.length) return { ok: false, error: `videos: one for TikTok: ${videoSpecText(network)}, in the company's files (listFiles; uploadLink to add one).` };
  if (videoPaths.length > maxVideos) return { ok: false, error: `videos: ${maxVideos === 1 ? "one" : `1 to ${maxVideos}`} for ${AD_NETWORK_LABEL[network]}${maxVideos > 1 ? ", one ad each" : ""}.` };
  const videos: AdVideoRef[] = [];
  for (const p of videoPaths) {
    const v = await draftVideo(env, company.id, p, network);
    if ("error" in v) return { ok: false, error: `video ${p}: ${v.error}` };
    videos.push(v);
  }
  const ref = async (path: string, label: string): Promise<AdImageRef | string> => {
    const got = await loadImage(env, company.id, path);
    if ("error" in got) return `${label}: ${got.error}`;
    // The approval is for these bytes: a file changed later isn't launched
    return { path, sha256: await sha256Hex(got.bytes), ...(imageSize(got.bytes) || {}) };
  };
  const images: AdImageRef[] = [];
  for (const p of paths) {
    const x = await ref(p, `image ${p}`);
    if (typeof x === "string") return { ok: false, error: x };
    images.push(x);
  }
  let logo: AdImageRef | undefined;
  let businessName: string | undefined;
  if (pmax) {
    const shapes = images.map((i) => imageShape(i.width, i.height));
    const off = images.find((i, k) => !shapes[k] || shapes[k] === "story" || (i.width || 0) < MIN_PIXELS[shapes[k]!][0] || (i.height || 0) < MIN_PIXELS[shapes[k]!][1]);
    if (off) return { ok: false, error: `images: ${off.path} is ${off.width && off.height ? `${off.width}x${off.height}` : "not readable as PNG or JPEG"}; Performance Max takes landscape 1.91:1 (at least 600x314), square 1:1 (300x300) or portrait 4:5 (480x600).` };
    if (!shapes.includes("landscape") || !shapes.includes("square")) return { ok: false, error: `images: ${what}.` };
    const logoPath = line(pick(input.logo, prev?.logo?.path), 300);
    if (!logoPath) return { ok: false, error: "logo: the business's square logo (at least 128x128, PNG or JPEG in the company's files) for Google Performance Max." };
    const l = await ref(logoPath, "logo");
    if (typeof l === "string") return { ok: false, error: l };
    if (imageShape(l.width, l.height) !== "square" || (l.width || 0) < 128) return { ok: false, error: `logo: square, at least 128x128 (${logoPath} is ${l.width || "?"}x${l.height || "?"}).` };
    logo = l;
    const co = await db.prepare(`SELECT name FROM "company" WHERE id = ?`).bind(company.id).first<{ name: string }>();
    const full = line(co?.name || "", 200);
    businessName = full.length <= PMAX.businessName ? full : full.slice(0, PMAX.businessName + 1).replace(/\s+\S*$/, "").slice(0, PMAX.businessName);
    if (!businessName) return { ok: false, error: "The company needs a name (updateCompany): Performance Max shows it on the ad." };
  }
  const today = dayOf(now);
  const startDate = line(pick(input.startDate, before?.start_date), 10) || null;
  const endDate = line(pick(input.endDate, before?.end_date), 10) || null;
  if ((startDate && (!DATE.test(startDate) || startDate < today)) || (endDate && (!DATE.test(endDate) || endDate < (startDate || today)))) return { ok: false, error: "startDate and endDate: YYYY-MM-DD, from today on, the end after the start (leave out: from launch until the cap)." };
  const identity = await getIdentity(db, company.id);
  const advertiser = line(identity?.organization || identity?.name || "", 100);
  if (!advertiser || !identity?.country) {
    return { ok: false, error: "The company's identity first (updateCompany identity: the business's legal name as organization, and its country): every ad says whose it is (EU Digital Services Act)." };
  }
  const spec: AdSpec = {
    objective: "traffic",
    countries,
    landingUrl,
    headlines,
    descriptions,
    keywords,
    ...(images.length ? { images } : {}),
    ...(videos.length ? { videos } : {}),
    ...(automated !== undefined ? { automated } : {}),
    ...(pmax ? { longHeadlines, logo, businessName } : {}),
    advertiser,
    ageMin,
    ...(category ? { category } : {})
  };
  const hash = await sha256Hex(JSON.stringify({ network, name, spec, daily, total, startDate, endDate, fee: ADS_FEE_BPS }));
  if (before) {
    // A changed proposal is a draft again: its card no longer matches
    const moved = await setRow(db, before.id, { network, name, spec: JSON.stringify(spec), spec_hash: hash, daily_budget_cents: daily, total_cap_cents: total, fee_bps: ADS_FEE_BPS, start_date: startDate, end_date: endDate, status: before.spec_hash === hash ? before.status : "draft", last_error: null }, ["draft", "proposed"], now);
    if (!moved) return { ok: false, error: "It changed in the meantime; read it again (adsStatus)." };
    return { ok: true, row: (await getCampaign(db, company.id, before.id))! };
  }
  const drafts = await db.prepare(`SELECT COUNT(*) AS n FROM ad_campaign WHERE company_id = ? AND status IN ('draft', 'proposed', 'approved')`).bind(company.id).first<{ n: number }>();
  if ((Number(drafts?.n) || 0) >= ADS.maxDrafts) return { ok: false, error: `${ADS.maxDrafts} drafts and proposals wait already; discard some first.` };
  const newId = "adc_" + crypto.randomUUID().replace(/-/g, "").slice(0, 20);
  await db
    .prepare(
      `INSERT INTO ad_campaign (id, company_id, network, name, status, spec, spec_hash, daily_budget_cents, total_cap_cents, fee_bps, start_date, end_date, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(newId, company.id, network, name, JSON.stringify(spec), hash, daily, total, ADS_FEE_BPS, startDate, endDate, nowIso(now), nowIso(now))
    .run();
  return { ok: true, row: (await getCampaign(db, company.id, newId))! };
}

/** A reservation booked to the ledger whose row didn't record it (a launch
 *  cut off between the two): recorded now, so it is released, never lost. */
async function recoverHold(db: D1Database, row: CampaignRow): Promise<CampaignRow> {
  if (row.reserved_micros) return row;
  const fromBalance = await db.prepare(`SELECT user_id, amount_micros FROM ad_balance_ledger WHERE ref = ?`).bind(`reserve:${row.id}`).first<{ user_id: string; amount_micros: number }>();
  const h = fromBalance || (await db.prepare(`SELECT user_id, amount_micros FROM wallet_ledger WHERE ref = ?`).bind(`ads:hold:${row.id}`).first<{ user_id: string; amount_micros: number }>());
  if (!h) return row;
  await db.prepare(`UPDATE ad_campaign SET reserved_micros = ?, user_id = ?, funding = ?, updated_at = ? WHERE id = ? AND reserved_micros = 0`).bind(-Number(h.amount_micros), h.user_id, fromBalance ? "balance" : "wallet", nowIso(), row.id).run();
  return (await getCampaign(db, row.company_id, row.id)) || row;
}

/** Discard a draft or a proposal (its card is closed by the caller). */
export async function discardCampaign(db: D1Database, companyId: string, id: string, now = Date.now()): Promise<{ ok: true; row: CampaignRow } | { ok: false; error: string }> {
  const read = await getCampaign(db, companyId, id);
  const row = read ? await recoverHold(db, read) : null;
  if (!row) return { ok: false, error: "No such campaign of this company." };
  if (row.reserved_micros) return { ok: false, error: "Money is reserved for it: stop it instead (adCampaign stop)." };
  if (!(await setRow(db, row.id, { status: "closed", closed_at: nowIso(now), pause_reason: null }, ["draft", "proposed", "approved"], now))) {
    return { ok: false, error: `It is ${row.status}: stop it instead (adCampaign stop).` };
  }
  return { ok: true, row };
}

// ---------- The card ----------

/** What each format means, on the card */
const FORMAT_TEXT: Record<string, string> = {
  "Performance Max": "Google Performance Max: Google picks who sees it and where (Search, YouTube, Gmail, Discover, Maps, partner sites), within the countries; it mixes these texts and images and may make a short video of them, on this landing page only",
  Search: "Google Search: shown on the keywords",
  "Advantage+ audience": "Meta Advantage+ audience: Meta picks who sees it, within the countries and the youngest age",
  "manual audience": "Meta: everyone in the countries from the youngest age"
};
/** What the founder's card and confirm page show: exactly what is approved. */
export function cardLines(row: CampaignRow): [string, string][] {
  const s = specOf(row);
  const fee = row.fee_bps / 100;
  const out: [string, string][] = [
    ["Network", AD_NETWORK_LABEL[row.network]],
    ["Campaign", row.name],
    ["Budget", `${money(row.daily_budget_cents / 100)} a day at the network; you pay network spend + ${fee}%`],
    ["Total cap", `${money(row.total_cap_cents / 100)}, our fee included: set aside from the owner's balance at launch; what isn't used goes back to it`],
    ["Dates", `${row.start_date || "from launch"} to ${row.end_date || "the cap"}`],
    ["Countries", s.countries.join(", ")],
    ["Ages", `${s.ageMin}+`],
    ["Landing page", s.landingUrl],
    ["Headlines", s.headlines.join(" | ")]
  ];
  if (s.descriptions.length) out.push(["Text", s.descriptions.join(" | ")]);
  const fmt = formatOf(row.network, s);
  // Performance Max: a signal for Google's AI, not where it shows
  if (s.keywords.length) out.push(fmt === "Performance Max" ? ["Search themes", `${s.keywords.join(", ")} (a hint for Google, not a limit)`] : ["Keywords", s.keywords.join(", ")]);
  if (fmt) out.splice(1, 0, ["Format", FORMAT_TEXT[fmt]]);
  if (s.longHeadlines?.length) out.push(["Long headlines", s.longHeadlines.join(" | ")]);
  for (const [i, im] of (s.images || []).entries()) out.push([(s.images!.length > 1 ? `Image ${i + 1}` : "Image"), `${im.path}${im.width ? ` (${im.width}x${im.height})` : ""} (sha256 ${String(im.sha256 || "").slice(0, 16)})`]);
  for (const [i, v] of (s.videos || []).entries())
    out.push([s.videos!.length > 1 ? `Video ${i + 1}` : "Video", `${v.path}: a video ad, ${v.width}x${v.height}, ${Math.round(v.seconds * 10) / 10} seconds, ${mbText(v.size)} (sha256 ${v.sha256.slice(0, 16)})`]);
  if (s.logo) out.push(["Logo", `${s.logo.path} (sha256 ${s.logo.sha256.slice(0, 16)})`]);
  if (s.businessName) out.push(["Business name", s.businessName]);
  if (row.network === "meta" && metaVariations(s) > 1) out.push(["Ads", `${metaVariations(s)} variations (the i-th headline, text and ${s.videos?.length ? "video" : "image"}; the first where there are fewer): Meta shows each and favours the one that works best`]);
  out.push(["Advertiser", `${s.advertiser} (shown as who the ad is for); paid for by ${ADS_PAYOR}`]);
  return out;
}

/** Mark a draft proposed with its card. */
export async function markProposed(db: D1Database, companyId: string, id: string, cardId: string, hash: string, now = Date.now()): Promise<boolean> {
  return setRow(db, id, { status: "proposed", card_id: cardId }, ["draft", "proposed"], now).then(async (ok) => {
    if (!ok) return false;
    const row = await getCampaign(db, companyId, id);
    return !!row && row.spec_hash === hash;
  });
}

/** The company may launch ads (the owner passes the gate, the ADS flag). */
export async function eligible(env: AdsEnv, companyId: string): Promise<{ ok: true; company: { id: string; slug: string; name: string; user_id: string } } | { ok: false; error: string }> {
  const company = await env.DB.prepare(`SELECT id, slug, name, user_id FROM "company" WHERE id = ?`).bind(companyId).first<{ id: string; slug: string; name: string; user_id: string }>();
  if (!company) return { ok: false, error: "No such company." };
  if (!adsOpenFor(env, company)) return { ok: false, error: "Ads aren't open for this company yet." };
  const plan = await getPlan(env as Env, company.user_id);
  if (!passesGate(plan)) return { ok: false, error: `Ads need ${CARD_GATE}.` };
  return { ok: true, company };
}

/** The founder confirmed the card (their click on the confirm link): the
 *  campaign is approved exactly as the card said, then launched. */
export async function approveCampaign(env: AdsEnv, companyId: string, id: string, hash: string, now = Date.now()): Promise<{ result: string } | { error: string; close?: boolean }> {
  const row = await getCampaign(env.DB, companyId, id);
  if (!row) return { error: "This campaign doesn't exist any more.", close: true };
  if (row.status !== "proposed" || row.spec_hash !== hash) return { error: "The campaign changed after this card was made (or was handled): nothing was approved. Your agent proposes it again.", close: true };
  // The founder's declarations (and consumer request) on the confirm page, for exactly this version
  const approval = await approvalFor(env.DB, id, hash, now, companyId);
  if (!approval) return { error: "Approve it on its confirm page, with the declarations ticked: nothing was approved." };
  const owner = await env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(companyId).first<{ user_id: string }>();
  if (!owner) return { error: "No such company.", close: true };
  if (!(await setRow(env.DB, id, { status: "approved", approved_at: nowIso(now), approved_by: owner.user_id, last_error: null }, ["proposed"], now))) return { error: "It was just handled.", close: true };
  // The confirmation on a durable medium before it starts: the card's lines, the declarations, withdrawal information.
  // Not sent: it doesn't start; the tick sends it and launches then
  const sent = await sendApprovalEmail(env as any, { approvalId: approval.id, companyId, campaignName: row.name, lines: cardLines(row), capUsd: money(row.total_cap_cents / 100) }).catch(() => false);
  if (!sent) return { result: "Approved. It starts once we could email you the confirmation of this approval (in a few minutes)." };
  const out = await launchCampaign(env, companyId, id, now);
  if (!out.ok) return { result: out.waiting ? `Approved. ${out.error}` : out.stopped ? `Approved, but it didn't start: ${out.error}` : out.running ? `Approved. ${out.error}` : `Approved. It didn't launch yet: ${out.error} Your agent launches it (adCampaign launch) once that is fixed.` };
  return { result: launchText(out.row) };
}

const launchText = (row: CampaignRow) =>
  row.status === "active"
    ? `Approved and live on ${AD_NETWORK_LABEL[row.network]}: ${money(row.reserved_micros / MICROS)} set aside from your balance.`
    : `Approved: made on ${AD_NETWORK_LABEL[row.network]} and paused, ${money(row.reserved_micros / MICROS)} set aside from your balance. Ads go live once we enable them.`;

// ---------- Launch ----------

async function openReserved(db: D1Database, where: string, bind: unknown[]): Promise<number> {
  const r = await db.prepare(`SELECT COALESCE(SUM(MAX(reserved_micros - charged_micros, 0)), 0) AS n FROM ad_campaign WHERE status IN ${OPEN} ${where}`).bind(...bind).first<{ n: number }>();
  return Number(r?.n) || 0;
}

/** Cleared funds: what is held for the company's ads is covered without money added in the
 *  last ADS.holdDays (a stolen card's top-up can't pay for ads that go live
 *  at once). The first test campaigns (funding "wallet"): always. */
async function cleared(db: D1Database, row: { company_id: string; user_id: string | null; funding?: string }, now: number): Promise<boolean> {
  if (row.funding !== "balance" || !row.user_id) return true;
  return balanceCleared(db, row.company_id, row.user_id, ADS.holdDays, now);
}

/** The company's account at a network: the one we have, or a new one. */
async function ensureAccount(env: AdsEnv, net: AdNetwork, company: { id: string; slug: string; name: string; user_id: string }, advertiser: string, country: string, now: number): Promise<AdAccountRow> {
  // Suspended at this network (the company, or its owner with another company, or the same person under another
  // account: their ID, a card or their email): never a new account there (circumvention)
  const people = await linkedUsers(env.DB, company.user_id);
  const suspended = await env.DB.prepare(`SELECT reason FROM ad_suspension WHERE network = ? AND (company_id = ? OR user_id IN (${people.map(() => "?").join(", ")})) LIMIT 1`)
    .bind(net.id, company.id, ...people)
    .first<{ reason: string }>();
  if (suspended) throw new Error(`${net.label} suspended this advertiser, so we can't run its ads there (a new account would get around the suspension). Another network may be possible.`);
  const have = await env.DB.prepare(`SELECT * FROM ad_account WHERE company_id = ? AND network = ?`).bind(company.id, net.id).first<AdAccountRow>();
  if (have?.status === "suspended") throw new Error(`The company's ${net.label} account is suspended.`);
  if (have) return have;
  if (!(await reserveDailyLimit(env.DB, "ads_accounts", ADS.accountsPerDay))) throw new Error(`${ADS.accountsPerDay} new ad accounts were made today, the most a day; it goes on tomorrow.`);
  const a = await net.account(env, { ...company, advertiser, country });
  await env.DB.prepare(`INSERT OR IGNORE INTO ad_account (company_id, network, external_id, shared, currency, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`)
    .bind(company.id, net.id, a.externalId, a.shared ? 1 : 0, a.currency, nowIso(now), nowIso(now))
    .run();
  return (await env.DB.prepare(`SELECT * FROM ad_account WHERE company_id = ? AND network = ?`).bind(company.id, net.id).first<AdAccountRow>())!;
}

/**
 * Launch an approved campaign: reserve the total cap from the owner's
 * wallet, make the account and the campaign at the network (paused), and
 * switch it on when ads are live. A launch that stopped half-way goes on
 * where it stopped (the reservation is made once: its ledger ref).
 */
export async function launchCampaign(env: AdsEnv, companyId: string, id: string, now = Date.now()): Promise<{ ok: true; row: CampaignRow } | { ok: false; error: string; waiting?: true; stopped?: true; running?: true }> {
  const db = env.DB;
  const read = await getCampaign(db, companyId, id);
  if (!read) return { ok: false, error: "No such campaign of this company." };
  const row = await recoverHold(db, read);
  if (row.status !== "approved") return { ok: false, error: row.status === "draft" || row.status === "proposed" ? "The founder hasn't approved it yet (adCampaign propose gives them the confirm link)." : `It is ${row.status} already.` };
  const noDpa = await adsDpa(env, companyId, row.network);
  if (noDpa) return { ok: false, error: noDpa };
  if (adsKilled(env)) return { ok: false, error: "Ads are switched off platform-wide for now (nothing launches); try again later." };
  // Ended or frozen: nothing launches, also a launch that already holds its reservation
  const prof = await adProfile(db, companyId);
  if (prof?.ended_at || prof?.frozen_at) return { ok: false, error: "The ads service of this company has ended or is frozen: nothing launches." };
  const net = NETWORKS[row.network];
  const why = net.unavailable(env) || net.unavailableFor?.(env, companyId);
  if (why) return { ok: false, error: `${net.label} isn't available: ${why}` };
  const ok = await eligible(env, companyId);
  if (!ok.ok) return ok;
  const company = ok.company;
  const total = row.total_cap_cents * CENT_MICROS;
  // Only for the owner who confirmed it, and only soon after: else it is proposed again
  if (row.reserved_micros ? row.user_id !== company.user_id : row.approved_by !== company.user_id || Date.parse(row.approved_at || "") < now - ADS.approvalHours * 3600_000) {
    if (!row.reserved_micros) await setRow(db, id, { status: "draft", card_id: null, approved_at: null, approved_by: null }, ["approved"], now);
    return { ok: false, error: row.reserved_micros ? "The company changed owner since it was approved: stop it (adCampaign stop)." : `The approval is more than ${ADS.approvalHours} hours old or from another owner: it is a draft again; propose it again.` };
  }
  // Who the founder is (KYC), and the sanctions lists, at every launch
  const kyc = await kycOf(db, company.user_id, now);
  if (kyc?.status !== "verified")
    return {
      ok: false,
      error:
        kyc?.status === "failed"
          ? `The identity check failed (${kyc.reason || "see support"}): ads aren't possible for this account.`
          : kyc?.status === "review"
            ? "The identity check waits for a person's review; campaigns launch once it is done."
            : "The founder verifies who they are first (once): adBalance verify gives the link."
    };
  const screen = await screenFounder(env as any, company.user_id, companyId, [specOf(row).advertiser], now);
  if (!screen.ok) return { ok: false, error: screen.why };
  // The founder's email as one of their keys (a ban follows it), then their tier: banned, held or limits
  const email = await db.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(company.user_id).first<{ email: string | null }>();
  await recordKey(env, company.user_id, "email", email?.email, now);
  const st = await founderStanding(env, company.user_id, now);
  if (st.tier === 0) return { ok: false, error: st.why || "Ads aren't possible for this account now." };
  // A report about the page it leads to waits for a decision: nothing launches there meanwhile
  const notice = await noticeOpenFor(db, specOf(row).landingUrl, 0, true, now, companyId);
  if (notice) return { ok: false, error: `A report about its landing page (#${notice}) waits for our decision or was upheld; write to support.` };
  if (!row.reserved_micros) {
    // Tier limits: the company's running daily budgets together, and what is open for the founder
    const daily = await db.prepare(`SELECT COALESCE(SUM(daily_budget_cents), 0) AS n FROM ad_campaign WHERE company_id = ? AND status IN ('launching', 'active', 'paused')`).bind(companyId).first<{ n: number }>();
    if ((Number(daily?.n) || 0) + row.daily_budget_cents > Math.round(st.dailyUsd * 100))
      return { ok: false, error: `Tier ${st.tier}: a company's running campaigns may spend €${st.dailyEur} (about ${money(st.dailyUsd)}) a day together; lower the daily budget or stop another campaign. ${st.next || ""}`.trim() };
    if ((await openReserved(db, "AND user_id = ?", [company.user_id])) + total > st.openUsd * MICROS)
      return { ok: false, error: `Tier ${st.tier}: at most €${st.openEur} (about ${money(st.openUsd)}) may be reserved and unused across the founder's campaigns; lower the total cap or wait for others to finish. ${st.next || ""}`.trim() };
    // Never before the founder has the confirmation of their approval (a durable medium, before it starts)
    const conf = await db
      .prepare(`SELECT p.emailed_at FROM ad_approval p JOIN "company" c ON c.id = p.company_id WHERE p.campaign_id = ? AND p.spec_hash = ? AND p.user_id = c.user_id ORDER BY p.id DESC LIMIT 1`)
      .bind(id, row.spec_hash)
      .first<{ emailed_at: string | null }>();
    if (!conf?.emailed_at) return { ok: false, error: "It starts once the founder has the confirmation email of their approval (we try again every 15 minutes)." };
    if (!(await reserveDailyLimit(db, `ads_launch:${companyId}`, ADS.launchesPerDay))) return { ok: false, error: `${ADS.launchesPerDay} launches today, the most a day for one company.` };
    const open = await db.prepare(`SELECT COUNT(*) AS n FROM ad_campaign WHERE company_id = ? AND status IN ${OPEN}`).bind(companyId).first<{ n: number }>();
    if ((Number(open?.n) || 0) >= ADS.maxOpen) return { ok: false, error: `${ADS.maxOpen} campaigns are open already; stop one first.` };
    if ((await openReserved(db, "AND company_id = ?", [companyId])) + total > ADS.companyOpenUsd * MICROS) return { ok: false, error: `At most ${money(ADS.companyOpenUsd)} may be reserved for one company's campaigns at once.` };
    if ((await openReserved(db, "", [])) + total > ADS.platformOpenUsd * MICROS) return { ok: false, error: "Ads are at their platform-wide limit for now; try again in a few days." };
  }
  if (!(await setRow(db, id, { status: "launching", last_error: null }, ["approved"], now))) return { ok: false, error: "It is being launched already." };
  const fail = async (why: string, retry = true) => {
    // What was set aside stays for the next try; after the approval's day the tick gives it back
    const kept = retry ? (await getCampaign(db, companyId, id))?.reserved_micros : 0;
    const msg = kept ? `${why.slice(0, 300)}${/[.!?]$/.test(why.slice(0, 300)) ? "" : "."} Its ${money(kept / MICROS)} stays set aside for another try; not launched within ${ADS.approvalHours} hours of the approval, it comes back to the balance by itself.` : why;
    await setRow(db, id, { status: "approved", last_error: msg.slice(0, 500) }, ["launching"]);
    return { ok: false as const, error: msg };
  };
  try {
    // 1. The money, before anything is made at the network
    if (!row.reserved_micros) {
      const r = await payCampaign(env as BalanceEnv, { companyId, userId: company.user_id, campaignId: id, micros: total, note: `${row.name} (${AD_NETWORK_LABEL[row.network]})` }, now);
      if (!r.ok) return fail(r.error);
      await setRow(db, id, { reserved_micros: total, user_id: company.user_id, funding: "balance" }, ["launching"], now);
    }
    // 2. The account and the campaign, paused
    const spec = specOf(row);
    const identity = await getIdentity(db, companyId);
    const account = await ensureAccount(env, net, company, spec.advertiser, String(identity?.country || spec.countries[0]), now);
    // As saved by now: another launch may have gone further between the first read and this one's claim
    const claimed = (await getCampaign(db, companyId, id)) || row;
    let ext: AdExt = { ...extOf(claimed), account: account.external_id };
    const save = async (next: AdExt) => {
      ext = { ...next, account: account.external_id };
      await setRow(db, id, { ext: JSON.stringify(ext) }, ["launching"]);
    };
    // In the account's currency (ads-fx.ts: the ECB's rate of the day)
    const rate = await usdPerUnit(account.currency);
    const made = await net.create(
      env,
      account,
      campaignInput(row, company.slug, rate),
      ext,
      save,
      (ref?: AdImageRef) => approvedImage(env, companyId, ref || spec.images?.[0]),
      (ref: AdVideoRef) => approvedVideo(env, companyId, ref)
    );
    // Made: no longer waiting for the network's processing
    const { wait: _wait, ...done } = made.ext;
    await save(done);
    const notes = made.notes.join(" ");
    // 3. On, when ads are live
    const mayRun = adsLive(env) && !adsKilled(env) && !net.pausedOnly?.(env) && (await clickedApproval(db, row)) && (await cleared(db, (await getCampaign(db, companyId, id))!, now));
    // A start date ahead: the cron switches it on that day
    const later = !!row.start_date && row.start_date > dayOf(now);
    // Only with its ad made (Meta without our Page, Snapchat without our Public Profile: not yet)
    const goLive = mayRun && !later && !!ext.ad;
    let asked: string | null = null;
    if (goLive) {
      // Known before it is asked: an answer that gets lost leaves a campaign that may run (maybeOn)
      // (a launch that took over 15 minutes may be back at approved by now, its money free to go back)
      asked = await askOn(db, id, "launching", now);
      if (!asked) throw new Error("The launch took too long and was set back: launch it again.");
      await net.setStatus(env, account, ext, true);
    }
    const saved = await setRow(db, id, { status: goLive ? "active" : "paused", pause_reason: goLive ? null : mayRun && later && ext.ad ? "start" : "waiting", live: goLive || claimed.live ? 1 : 0, launched_at: nowIso(now), last_error: notes || null }, ["launching"], now);
    if (asked) await answeredOn(db, id, asked);
    // It took so long that the tick set it back: what the network switched on just now goes off again
    if (asked && !saved && (await getCampaign(db, companyId, id))?.status !== "active") {
      await settleOff(env, row, now);
      return { ok: false, error: "The launch took too long and was set back: launch it again." };
    }
    return { ok: true, row: (await getCampaign(db, companyId, id))! };
  } catch (e) {
    if (e instanceof AdNotReady) {
      // The network is still processing a video (its upload is in ext): the tick goes on from there
      const cur = await getCampaign(db, companyId, id);
      const ext = cur ? extOf(cur) : {};
      await setRow(db, id, { ext: JSON.stringify({ ...ext, wait: ext.wait || nowIso(now) }) }, ["launching"]);
      return { ...(await fail(`${e.message} It goes on by itself within 15 minutes.`, false)), waiting: true as const };
    }
    if (e instanceof AdRefused) {
      // The network refused the approved video (its upload deleted there where it can be): nothing waits on it, and
      // the approval covers only that video, so the campaign is stopped (its reservation back) and the owner told why
      const cur = await getCampaign(db, companyId, id);
      const { wait: _w, ...ext } = cur ? extOf(cur) : {};
      await setRow(db, id, { ext: JSON.stringify(ext) }, ["launching"]);
      const why = `${e.message.slice(0, 400)} Export the video again (MP4, H.264) and propose a new campaign with it.`;
      const out = await fail(why, false);
      await endForVideo(env, (await getCampaign(db, companyId, id))!, why, now);
      return { ...out, error: `${why} The campaign is stopped; its money went back to the founder's balance.`, stopped: true as const };
    }
    const why = String((e as Error)?.message || e).slice(0, 400);
    const cur = await getCampaign(db, companyId, id);
    // Switching it on failed, or only its answer did
    if (cur?.live && cur.status === "launching" && !(await maybeOn(env, cur, why, now))) return { ok: false, running: true as const, error: `The network's answer got lost (${why}), so it counts as running: we read its numbers and it stays within its cap; pause or stop it as any campaign.` };
    return fail(why);
  }
}

/** A launch that failed or was cut off while it was switched on at the network: off there, then approved again (true).
 *  The network doesn't take that: it counts as running, so its spend is read and every stop works (false). */
async function maybeOn(env: AdsEnv, row: CampaignRow, why: string, now: number): Promise<boolean> {
  const account = await accountOf(env.DB, row);
  if (!account || !(await switchOff(env, row, account, now))) return setRow(env.DB, row.id, { status: "approved", last_error: why.slice(0, 500) }, ["launching"], now);
  await setRow(env.DB, row.id, { status: "active", pause_reason: null, launched_at: nowIso(now), last_error: why.slice(0, 500) }, ["launching"], now);
  return false;
}

/** A campaign whose video the network refused or never finished: stopped (the reservation back, once, through the
 *  ledger; what was made removed at the network) and the owner emailed the reason. */
async function endForVideo(env: AdsEnv, row: CampaignRow, why: string, now: number): Promise<void> {
  const r = await stopCampaign(env, row, "video", now).catch((e) => ({ ok: false as const, error: String((e as Error)?.message || e) }));
  if (!r.ok) console.error("ads: campaign with a refused video not stopped", row.id, r.error.slice(0, 200));
  // The reason kept on it (with what the close said, e.g. not removed at the network)
  const after = await getCampaign(env.DB, row.company_id, row.id);
  if (after) await setRow(env.DB, row.id, { last_error: [...new Set([why, after.last_error])].filter(Boolean).join(" ").slice(0, 500) }, [after.status], now).catch(() => {});
  await tell(env, row, `Ad campaign "${row.name}" stopped: its video`, [
    `Your ad campaign "${row.name}" on ${AD_NETWORK_LABEL[row.network]} didn't start.`,
    "",
    why,
    "",
    "Nothing was spent: its money went back to your balance."
  ]).catch(() => {});
}

const FINISH_MS = 15 * 60_000;
/** A TikTok campaign made without its ad (no TikTok account was linked to its ad account yet: that takes the ad
 *  account, which its launch makes): the ad made now, as approved, switched off; the campaign stays paused and is
 *  resumed as any other. Admin finish-ad. Its pause_reason "finishing" is the claim: one at a time. */
export async function finishAd(env: AdsEnv, companyId: string, id: string, now = Date.now()): Promise<{ ok: true; row: CampaignRow } | { ok: false; error: string; waiting?: true }> {
  const db = env.DB;
  const row = await getCampaign(db, companyId, id);
  if (!row) return { ok: false, error: "No such campaign of this company." };
  const net = NETWORKS[row.network];
  if (row.network !== "tiktok") return { ok: false, error: "Only for a TikTok campaign." };
  if (row.status !== "paused" || !["waiting", "founder", "admin", "finishing"].includes(row.pause_reason || "")) return { ok: false, error: `It is ${row.status}${row.pause_reason ? ` (${row.pause_reason})` : ""}: only a paused campaign that waits for its ad is finished.` };
  if (extOf(row).ad || !extOf(row).campaign) return { ok: false, error: extOf(row).ad ? "Its ad is made already." : "It isn't made at the network." };
  if (adsKilled(env)) return { ok: false, error: "Ads are switched off platform-wide for now." };
  const why = (await adsDpa(env, companyId, row.network)) || net.unavailable(env);
  if (why) return { ok: false, error: why };
  const company = await db.prepare(`SELECT slug, user_id FROM "company" WHERE id = ?`).bind(companyId).first<{ slug: string; user_id: string }>();
  if (!company || company.user_id !== row.user_id) return { ok: false, error: "The company changed owner since it was approved: stop it." };
  const prof = await adProfile(db, companyId);
  if (prof?.ended_at || prof?.frozen_at) return { ok: false, error: "The ads service of this company has ended or is frozen." };
  const st = await founderStanding(env, company.user_id, now);
  if (st.tier === 0) return { ok: false, error: st.why || "Ads aren't possible for this account now." };
  if (row.end_date && row.end_date < dayOf(now)) return { ok: false, error: "Its end date passed; stop it." };
  // The approval is for this very version (a paused campaign can't be edited; its video's bytes are checked again below)
  if (!(await db.prepare(`SELECT 1 AS x FROM ad_approval WHERE campaign_id = ? AND spec_hash = ? AND company_id = ? AND user_id = ?`).bind(id, row.spec_hash, companyId, company.user_id).first())) return { ok: false, error: "No approval of the owner for this version of it." };
  const account = await accountOf(db, row);
  if (!account) return { ok: false, error: "No account at the network for this company." };
  // Why it was paused, kept on the row (ext.was) while its ad is made: one cut off goes back to that (not known: the
  // founder's, which nothing resumes by itself)
  let back = row.pause_reason === "finishing" ? extOf(row).was || "founder" : row.pause_reason;
  const claim = await db.prepare(`UPDATE ad_campaign SET ext = json_set(ext, '$.was', ?5), pause_reason = 'finishing', updated_at = ?2 WHERE id = ?1 AND status = 'paused' AND pause_reason = ?3 AND (?3 != 'finishing' OR updated_at < ?4)`).bind(id, nowIso(now), row.pause_reason, nowIso(now - FINISH_MS), back).run();
  if (!claim.meta?.changes) return { ok: false, error: "Its ad is being made already, or it changed just now: read it again." };
  const mine = (sets: string, ...values: unknown[]) => db.prepare(`UPDATE ad_campaign SET ${sets}, updated_at = ?2 WHERE id = ?1 AND status = 'paused' AND pause_reason = 'finishing'`).bind(id, nowIso(), ...values).run();
  try {
    // As saved now: another finish may have ended between the read and the claim
    const fresh = (await getCampaign(db, companyId, id))!;
    if (extOf(fresh).ad) return { ok: false, error: "Its ad is made already." };
    const save = async (ext: AdExt) => {
      if (!(await mine("ext = ?3", JSON.stringify({ ...ext, account: account.external_id }))).meta?.changes) throw new Error("It was stopped or changed meanwhile: read it again.");
    };
    const made = await net.create(
      env,
      account,
      campaignInput(fresh, company.slug, await usdPerUnit(account.currency)),
      { ...extOf(fresh), account: account.external_id },
      save,
      (ref?: AdImageRef) => approvedImage(env, companyId, ref || specOf(fresh).images?.[0]),
      (ref: AdVideoRef) => approvedVideo(env, companyId, ref)
    );
    await mine("last_error = ?3", made.notes.join(" ") || null);
    if (!made.ext.ad) return { ok: false, error: made.notes.join(" ") || "Its ad isn't made yet." };
    // Its start date is ahead: the cron switches it on that day, as after a launch with its ad
    if (back === "waiting" && adsLive(env) && !net.pausedOnly?.(env) && row.start_date && row.start_date > dayOf(now)) back = "start";
  } catch (e) {
    if (e instanceof AdNotReady) return { ok: false, waiting: true, error: `${e.message} Run finish-ad again in a few minutes: it goes on where it stopped.` };
    return { ok: false, error: String((e as Error)?.message || e).slice(0, 500) };
  } finally {
    await mine("ext = json_remove(ext, '$.was'), pause_reason = ?3", back);
  }
  return { ok: true, row: (await getCampaign(db, companyId, id))! };
}

/** A campaign as the networks make it: its budgets in the account's currency (rate: dollars per unit), the total what
 *  the reservation pays for, less our fee (the network's own lifetime cap where it has one). */
const campaignInput = (row: CampaignRow, companySlug: string, rate: number): AdCampaignInput => ({
  id: row.id,
  name: row.name,
  companySlug,
  spec: specOf(row),
  dailyBudgetMicros: Math.floor((row.daily_budget_cents * CENT_MICROS) / rate),
  totalBudgetMicros: Math.floor((row.total_cap_cents * CENT_MICROS) / (1 + row.fee_bps / 10_000) / rate),
  startDate: row.start_date,
  endDate: row.end_date
});

/** The network checks a campaign as it would be made, spending nothing
 *  (Google's validateOnly, after Performance Max's text assets are made;
 *  admin "validate"): null when it would be
 *  accepted, else why. Needs the company's account there (or our shared one). */
export async function validateCampaign(env: AdsEnv, row: CampaignRow): Promise<{ ok: true } | { ok: false; error: string }> {
  const net = NETWORKS[row.network];
  if (!net.validate) return { ok: false, error: `${AD_NETWORK_LABEL[row.network]} has no check without making the campaign.` };
  const company = await env.DB.prepare(`SELECT slug FROM "company" WHERE id = ?`).bind(row.company_id).first<{ slug: string }>();
  const shared = row.network === "google" && sharedAccountFor(env, row.company_id) ? String(env.GOOGLE_ADS_CUSTOMER_ID || "").replace(/-/g, "") : "";
  const account = (await accountOf(env.DB, row)) || (shared ? { company_id: row.company_id, network: row.network, external_id: shared, shared: 1, currency: "USD", status: "active" } : null);
  if (!account || !company) return { ok: false, error: "No account at the network for this company yet." };
  const rate = await usdPerUnit(account.currency);
  const why = await net.validate(
    env,
    account,
    campaignInput(row, company.slug, rate),
    (ref) => approvedImage(env, row.company_id, ref || specOf(row).images?.[0])
  );
  return why ? { ok: false, error: why } : { ok: true };
}

// ---------- Pause, resume, stop, close ----------

async function accountOf(db: D1Database, row: CampaignRow): Promise<AdAccountRow | null> {
  return db.prepare(`SELECT * FROM ad_account WHERE company_id = ? AND network = ?`).bind(row.company_id, row.network).first<AdAccountRow>();
}

// The row says what must be true, and the ticks make it so (research/ads-build.md, "On and off"):
// - status "active" (or "launching"): it may run. "paused", "stopped", "approved": it must be off. A pause or stop writes that
//   first and calls the network after; a network that refuses changes nothing in the row.
// - ext.on: it may be on at the network. Written before a call that switches it on; taken away only by an off the network
//   confirmed after that call was over. "ask <time>": the call is out, or its answer got lost (over after ASK_MS).
//   "on <time>": answered.
// - ext.off: when an off was last confirmed. It ran (live) and has neither: from before these marks, so it may be on.
// - ext.refused: the network's words when it last refused the off. ext.due: since when an off has no answer (the worker
//   was cut off while the network hung). ext.told: when an admin heard of either.
// - ext.crossed: a resume and an earlier off passed each other: "active" here, maybe off there (adminView). Only shown.
// - ext.tried, ext.read: when a tick last began to ask it off, or to read it (before the call: the ticks take turns by it).
// - So: must be off, and ext.on is there: every tick switches it off and reads its spend, and it isn't closed.
const ASK_MS = 15 * 60_000;
const onMark = (kind: "ask" | "on", now: number) => `${kind} ${nowIso(now)} ${crypto.randomUUID().slice(0, 8)}`;

/** Before a call that switches it on: it may be on from here (its mark; null: it changed meanwhile, ask nothing). From "paused" also the claim (a pause or stop since it was
 *  read wins: its reason is another one). */
async function askOn(db: D1Database, id: string, from: "launching" | "paused", now: number, reason: string | null = null, sets: Record<string, unknown> = {}): Promise<string | null> {
  const keys = Object.keys(sets);
  const mark = onMark("ask", now);
  const r = await db
    .prepare(
      `UPDATE ad_campaign SET live = 1, ext = json_remove(json_set(ext, '$.on', ?1), '$.refused', '$.told', '$.due', '$.off', '$.crossed'), updated_at = ?2${from === "paused" ? ", status = 'active', pause_reason = NULL" : ""}${keys.map((k, i) => `, ${k} = ?${5 + i}`).join("")}
        WHERE id = ?3 AND status = '${from}'${from === "paused" ? " AND pause_reason IS ?4" : " AND ?4 IS NULL"}`
    )
    .bind(mark, nowIso(now), id, reason, ...keys.map((k) => sets[k] ?? null))
    .run();
  return r.meta?.changes ? mark : null;
}
/** The network answered that it is on: that call is over (a newer call's mark stays). */
const answeredOn = (db: D1Database, id: string, mark: string) =>
  db.prepare(`UPDATE ad_campaign SET ext = json_set(ext, '$.on', ?2) WHERE id = ?1 AND (json_extract(ext, '$.on') IS NULL OR json_extract(ext, '$.on') = ?3)`).bind(id, onMark("on", Date.now()), mark).run();

/** A pause or stop on the row, before the network is asked (one that ran without a mark gets it here). keep: the
 *  reasons of a pause that stay as they are. */
async function wantOff(db: D1Database, id: string, sets: Record<string, unknown>, now: number, keep: readonly string[] = []): Promise<boolean> {
  const keys = Object.keys(sets);
  const r = await db
    .prepare(`UPDATE ad_campaign SET ext = CASE WHEN status = 'active' AND json_extract(ext, '$.on') IS NULL THEN json_set(ext, '$.on', ?1) ELSE ext END, updated_at = ?2, ${keys.map((k, i) => (k === "pause_reason" && keep.length ? `${k} = CASE WHEN status = 'paused' AND pause_reason IN (${keep.map((x) => `'${x}'`).join(", ")}) THEN pause_reason ELSE ?${4 + i} END` : `${k} = ?${4 + i}`)).join(", ")} WHERE id = ?3 AND status IN ('active', 'paused')`)
    .bind(onMark("on", now), nowIso(now), id, ...keys.map((k) => sets[k] ?? null))
    .run();
  return !!r.meta?.changes;
}

/** Must be off and may be on, one campaign or all: since when that is (ext.due), until the network answers. One that ran
 *  before these marks gets ext.on here. */
async function markDue(db: D1Database, now: number, id: string | null = null): Promise<void> {
  const where = `(?2 IS NULL OR id = ?2) AND json_extract(ext, '$.campaign') IS NOT NULL`;
  await db.prepare(`UPDATE ad_campaign SET ext = json_set(ext, '$.on', ?1) WHERE ${where} AND status IN ('approved', 'paused', 'stopped') AND live = 1 AND json_extract(ext, '$.on') IS NULL AND json_extract(ext, '$.off') IS NULL`).bind(`on ${nowIso(now)} before`, id).run();
  await db.prepare(`UPDATE ad_campaign SET ext = json_set(ext, '$.due', ?1) WHERE ${where} AND status IN ('approved', 'paused', 'stopped') AND json_extract(ext, '$.on') IS NOT NULL AND json_extract(ext, '$.due') IS NULL`).bind(nowIso(now), id).run();
}

/** Off at the network: null, or why it isn't (its words, kept on the row for the ticks and the admins' email). Never throws for the network. */
async function switchOff(env: AdsEnv, row: CampaignRow, account: AdAccountRow, now: number): Promise<string | null> {
  const seen = extOf((await getCampaign(env.DB, row.company_id, row.id)) || row).on || null;
  // A launch cut off, too: no answer to this is told by a later tick
  await env.DB.prepare(`UPDATE ad_campaign SET ext = json_set(ext, '$.due', ?2) WHERE id = ?1 AND status NOT IN ('active', 'closed') AND json_extract(ext, '$.due') IS NULL`).bind(row.id, nowIso(now)).run();
  // Resumed or launched while this off was out: which of the two the network took last isn't known
  const crossed = async () => {
    if (WANTS_OFF.has(row.status)) await env.DB.prepare(`UPDATE ad_campaign SET ext = json_set(ext, '$.crossed', ?2) WHERE id = ?1 AND status IN ('launching', 'active')`).bind(row.id, nowIso(now)).run();
  };
  try {
    await NETWORKS[row.network].setStatus(env, account, extOf(row), false);
  } catch (e) {
    const why = String((e as Error)?.message || e).slice(0, 300) || "no answer";
    await env.DB.prepare(`UPDATE ad_campaign SET ext = CASE WHEN status IN ('approved', 'paused', 'stopped') AND json_extract(ext, '$.on') IS NOT NULL THEN json_remove(json_set(ext, '$.refused', ?2), '$.due') ELSE json_remove(ext, '$.due') END WHERE id = ?1`).bind(row.id, why).run();
    await crossed();
    return why;
  }
  // An on that is still on its way may land after this off: the mark stays until its call is surely over
  const over = !seen?.startsWith("ask ") || (Date.parse(seen.split(" ")[1]) || 0) <= now - ASK_MS;
  await env.DB.prepare(`UPDATE ad_campaign SET ext = CASE WHEN ?3 = 1 AND json_extract(ext, '$.on') IS ?2 THEN json_set(json_remove(ext, '$.on', '$.refused', '$.told', '$.due'), '$.off', ?4) ELSE json_remove(ext, '$.refused', '$.told', '$.due') END WHERE id = ?1`)
    .bind(row.id, seen, over ? 1 : 0, nowIso(now))
    .run();
  await crossed();
  return null;
}

/** What must be off and may be on, by the row as it is now: off at the network (null: it is off, or never was on; else why not). */
async function settleOff(env: AdsEnv, row: CampaignRow, now: number): Promise<string | null> {
  await markDue(env.DB, now, row.id);
  const cur = await getCampaign(env.DB, row.company_id, row.id);
  if (!cur || !WANTS_OFF.has(cur.status) || !extOf(cur).on || !extOf(cur).campaign) return null;
  const account = await accountOf(env.DB, cur);
  return account ? switchOff(env, cur, account, now) : null;
}

const TELL_OFF_MS = 6 * 3600_000;
/** An off without an answer for this long: its worker was cut off (a call ends within 2 minutes, the ticks are 15 apart) */
const NO_ANSWER_MS = 10 * 60_000;
/** Campaigns the network didn't switch off (refused, or no answer): one email per network, when one of them wasn't told in
 *  the last 6 hours. Before the tick's calls (what the last one left: a hanging network cuts a tick off) and after them. */
async function tellStillOn(env: AdsEnv, now: number): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT * FROM ad_campaign WHERE status IN ('launching', 'approved', 'paused', 'stopped') AND ((status != 'launching' AND json_extract(ext, '$.refused') IS NOT NULL) OR json_extract(ext, '$.due') <= ?) LIMIT 500`).bind(nowIso(now - NO_ANSWER_MS)).all<CampaignRow>();
  const by = new Map<AdNetworkId, CampaignRow[]>();
  for (const r of results ?? []) by.set(r.network, [...(by.get(r.network) || []), r]);
  for (const [network, rows] of by) {
    if (!rows.some((r) => (Date.parse(extOf(r).told || "") || 0) <= now - TELL_OFF_MS)) continue;
    // Claimed first (two ticks at once send one email)
    const mine: CampaignRow[] = [];
    for (const r of rows) {
      const c = await env.DB.prepare(`UPDATE ad_campaign SET ext = json_set(ext, '$.told', ?2) WHERE id = ?1 AND json_extract(ext, '$.told') IS ?3 AND (json_extract(ext, '$.refused') IS NOT NULL OR json_extract(ext, '$.due') IS NOT NULL)`).bind(r.id, nowIso(now), extOf(r).told ?? null).run();
      if (c.meta?.changes) mine.push(r);
    }
    if (!mine.length) continue;
    const lines = mine.slice(0, 50).map((r) => `<li>${esc(r.id)} (${esc(r.name)}, company ${esc(r.company_id)}, ad account ${esc(extOf(r).account || "?")}): ${r.status}${r.pause_reason ? `, ${esc(r.pause_reason)}` : ""}. ${extOf(r).refused ? `It said: ${esc(extOf(r).refused)}` : `No answer since ${esc(extOf(r).due)}`}</li>`);
    const label = AD_NETWORK_LABEL[network];
    const sent = await alertOwner(
      env,
      null,
      `Ads: campaigns ${label} didn't switch off`,
      `<p>These ${mine.length} campaigns must be off on ${esc(label)}, but it didn't take it. They may still run and spend. We try again every 15 minutes and read their spend; switch them off there by hand if this goes on. A stopped one is closed once it is off (one that is gone or dead there: admin close).</p><ul>${lines.join("")}</ul>${mine.length > 50 ? `<p>And ${mine.length - 50} more.</p>` : ""}`
    ).catch(() => false);
    // Not sent: the next tick tells it
    if (!sent) for (const r of mine) await env.DB.prepare(`UPDATE ad_campaign SET ext = json_remove(ext, '$.told') WHERE id = ?1 AND json_extract(ext, '$.told') = ?2`).bind(r.id, nowIso(now)).run();
  }
}

/** Pause a campaign (reason: why; one of ours that it has already stays): on the row at once, then off at the network. stillOn: the network didn't take it yet, the ticks go on trying. */
export async function pauseCampaign(env: AdsEnv, row: CampaignRow, reason: string, now = Date.now()): Promise<{ ok: true; stillOn?: string } | { ok: false; error: string }> {
  if (row.status !== "active" && row.status !== "paused") return { ok: false, error: `It is ${row.status}: only a running or paused campaign pauses.` };
  if (!(await wantOff(env.DB, row.id, { status: "paused", pause_reason: reason }, now, ADMIN_ONLY_RESUME.has(reason) ? [...ADMIN_ONLY_RESUME] : OUR_PAUSE))) return { ok: false, error: "It changed just now; read it again." };
  const stillOn = await settleOff(env, row, now);
  return { ok: true, ...(stillOn ? { stillOn } : {}) };
}

/** Switch a paused campaign on again (ads live, no kill switch, the balance not below zero nor frozen). */
export async function resumeCampaign(env: AdsEnv, row: CampaignRow, now = Date.now(), by: "founder" | "admin" = "founder"): Promise<{ ok: true } | { ok: false; error: string }> {
  if (row.status !== "paused") return { ok: false, error: `It is ${row.status}: only a paused campaign resumes.` };
  const noDpa = await adsDpa(env, row.company_id, row.network);
  if (noDpa) return { ok: false, error: noDpa };
  if (by === "founder" && row.pause_reason && ADMIN_ONLY_RESUME.has(row.pause_reason)) return { ok: false, error: `It is paused because ${PAUSE_TEXT[row.pause_reason]}; only support resumes it.` };
  // The landing page as approved (read again hourly while paused for it; an admin may accept the new page)
  if (row.pause_reason === "landing") {
    const land = await landingOf(env.DB, row.id);
    if (land?.status === "changed") return { ok: false, error: `Its landing page still differs from the approved one (${land.last_why || "changed"}): change it back (we check hourly) or propose a new campaign.` };
  }
  // A report about the page it leads to waits for a decision (whatever paused it): only support resumes it meanwhile
  if (by === "founder") {
    const notice = await noticeOpenFor(env.DB, specOf(row).landingUrl, 0, true, now, row.company_id);
    if (notice) return { ok: false, error: `A report about its landing page (#${notice}) waits for our decision or was upheld; write to support.` };
  }
  // Banned, held for a review, or not verified: nothing runs
  if (row.user_id) {
    const st = await founderStanding(env, row.user_id, now);
    if (st.tier === 0) return { ok: false, error: st.why || "Ads aren't possible for this account now." };
  }
  if (!adsLive(env)) return { ok: false, error: "Ads aren't live yet: the campaign stays paused at the network until we enable ads." };
  if (adsKilled(env)) return { ok: false, error: "Ads are switched off platform-wide for now." };
  const pausedOnly = NETWORKS[row.network].pausedOnly?.(env);
  if (pausedOnly) return { ok: false, error: pausedOnly };
  if (!(await clickedApproval(env.DB, row))) return { ok: false, error: "The founder didn't approve it on its confirm page (an admin's test): it stays paused. Propose a new campaign." };
  if (row.end_date && row.end_date < dayOf(now)) return { ok: false, error: "Its end date passed; stop it and draft a new one." };
  const ok = await eligible(env, row.company_id);
  if (!ok.ok) return ok;
  if (row.user_id && row.funding === "balance") {
    if ((await balanceOf(env.DB, row.company_id, row.user_id)) < 0) return { ok: false, error: "What was set aside for this company's ads is below zero: write to support." };
    const p = await adProfile(env.DB, row.company_id);
    if (p?.frozen_at || p?.ended_at) return { ok: false, error: "The ads of this company are frozen or its ads service ended: it can't run." };
  }
  if (row.user_id && row.user_id !== ok.company.user_id) return { ok: false, error: "The company changed owner since it was approved: stop it." };
  if (!(await cleared(env.DB, row, now))) return { ok: false, error: `Money added in the last ${ADS.holdDays} days doesn't pay for ads yet (cleared funds); try again then.` };
  if (gross(row, row.spent_micros) >= capLine(row)) return { ok: false, error: "It has used its total cap; stop it." };
  const account = await accountOf(env.DB, row);
  if (!account || !extOf(row).campaign) return { ok: false, error: "It isn't made at the network; nothing to resume." };
  if (!extOf(row).ad) return { ok: false, error: `Its ad isn't made yet: ${NETWORKS[row.network].notes(env).slice(1).join(" ") || "the network's setup isn't finished"}` };
  // Claimed first: a pause or stop from here on says so on the row
  const asked = await askOn(env.DB, row.id, "paused", now, row.pause_reason, row.pause_reason === "overspend" ? { spend_day: dayOf(now), spend_day_start_micros: row.spent_micros } : {});
  if (!asked) return { ok: false, error: "It changed just now; read it again." };
  try {
    await NETWORKS[row.network].setStatus(env, account, extOf(row), true);
  } catch (e) {
    // Its answer may be what got lost: paused again, and off (refused, or an on that lands late: the ticks go on)
    await setRow(env.DB, row.id, { status: "paused", pause_reason: row.pause_reason }, ["active"]);
    await settleOff(env, row, now);
    throw e;
  }
  await answeredOn(env.DB, row.id, asked);
  // Stopped or paused while the network switched it on: their off may have come first, so off again
  const cur = await getCampaign(env.DB, row.company_id, row.id);
  if (cur?.status === "active") return { ok: true };
  const stillOn = await settleOff(env, row, now);
  return { ok: false, error: `It was stopped or paused meanwhile, so it ${stillOn ? "goes off again: the network hasn't taken that yet, we keep trying" : "stays off"}.` };
}

/** Where a campaign is stopped: its reservation less a few hours of the daily budget (late reports). */
const capLine = (row: CampaignRow) => row.reserved_micros - Math.round((gross(row, row.daily_budget_cents * CENT_MICROS) * ADS.capMarginHours) / 24);

/** Stop for good: on the row at once, then off at the network (stillOn: it didn't take it yet, the ticks go
 *  on trying); closed (the rest of the reservation back) once its numbers settled, at once when it never ran. */
export async function stopCampaign(env: AdsEnv, read: CampaignRow, reason: string, now = Date.now()): Promise<{ ok: true; row: CampaignRow; stillOn?: string } | { ok: false; error: string }> {
  const row = await recoverHold(env.DB, read);
  // An approved launch that stopped half-way: its reservation back, what was made removed
  if (row.status === "approved" && row.reserved_micros) {
    if (!(await setRow(env.DB, row.id, { status: "stopped", pause_reason: reason, stopped_at: nowIso(now) }, ["approved"], now))) return { ok: false, error: "It changed just now; try again." };
    // It was on at the network for a moment (maybeOn): closed once its numbers are final, like any that ran
    if (!row.live) await closeCampaign(env, (await getCampaign(env.DB, row.company_id, row.id))!, now);
    return { ok: true, row: (await getCampaign(env.DB, row.company_id, row.id))! };
  }
  if (row.status === "draft" || row.status === "proposed" || row.status === "approved") {
    const d = await discardCampaign(env.DB, row.company_id, row.id, now);
    return d.ok ? { ok: true, row: (await getCampaign(env.DB, row.company_id, row.id))! } : d;
  }
  if (row.status !== "active" && row.status !== "paused") return { ok: false, error: `It is ${row.status}.` };
  if (!(await wantOff(env.DB, row.id, { status: "stopped", pause_reason: reason, stopped_at: nowIso(now) }, now))) return { ok: false, error: `It is ${(await getCampaign(env.DB, row.company_id, row.id))?.status || "gone"}.` };
  const stillOn = await settleOff(env, row, now);
  const after = (await getCampaign(env.DB, row.company_id, row.id))!;
  if (!after.live) await closeCampaign(env, after, now);
  return { ok: true, row: (await getCampaign(env.DB, row.company_id, row.id))!, ...(stillOn ? { stillOn } : {}) };
}

/** A stopped campaign's last numbers read, the unused reservation back to
 *  the ads ledger (once: its ref; the first test campaigns: straight to the
 *  usage wallet), from there to the founder's balance, and the campaign removed at the network. */
export async function closeCampaign(env: AdsEnv, row: CampaignRow, now = Date.now()): Promise<void> {
  if (row.status !== "stopped") return;
  const account = await accountOf(env.DB, row);
  const ext = extOf(row);
  if (account && ext.campaign && row.live) await syncNumbers(env, row, account, now).catch(() => {});
  const fresh = (await getCampaign(env.DB, row.company_id, row.id))!;
  const back = Math.max(0, fresh.reserved_micros - fresh.charged_micros);
  if (back > 0 && fresh.user_id) {
    if (fresh.funding === "balance") {
      await releaseToBalance(env.DB, { companyId: fresh.company_id, userId: fresh.user_id, campaignId: fresh.id, micros: back, note: `${fresh.name} (unused, back)`, now });
      // ... and on to the founder's balance (cut off or refused here: the cron's sweepUnused)
      await returnUnused(env as BalanceEnv, fresh.company_id, fresh.user_id, { reason: `${fresh.name}: not used`.slice(0, 200), campaignId: fresh.id }, now).catch((e) => console.error("ads: unused money not returned yet", fresh.id, String((e as Error)?.message || e).slice(0, 200)));
    } else await chargeWallet(env.DB, { userId: fresh.user_id, companyId: fresh.company_id, kind: "ads", micros: -back, ref: `ads:release:${fresh.id}`, note: `ads: ${fresh.name} (unused, back)`, prepaid: false, now });
  }
  let err: string | null = null;
  if (account && ext.campaign) {
    try {
      await NETWORKS[fresh.network].remove(env, account, ext);
      // Gone there: nothing left to switch off, also when this close is cut off here
      await env.DB.prepare(`UPDATE ad_campaign SET ext = json_set(json_remove(ext, '$.on', '$.refused', '$.told', '$.due'), '$.off', ?) WHERE id = ?`).bind(nowIso(now), fresh.id).run();
    } catch (e) {
      err = `Not removed at the network: ${String((e as Error)?.message || e).slice(0, 300)}`;
    }
  }
  // Its last numbers are this month's (closeMonth)
  const final = (await getCampaign(env.DB, fresh.company_id, fresh.id))!;
  await snapshot(env.DB, final, monthOfIso(nowIso(now))!);
  await setRow(env.DB, fresh.id, { status: "closed", closed_at: nowIso(now), last_error: err }, ["stopped"], now);
}

// ---------- The numbers (cron) ----------

/** The network cost a campaign's charge covers: never the overage, which is ours. */
export const billable = (row: { spent_micros: number; charged_micros: number; fee_bps: number }) => Math.min(row.spent_micros, Math.floor((row.charged_micros * 10_000) / (10_000 + row.fee_bps)));
const monthOfIso = (iso: string | null) => (iso ? iso.slice(0, 7) : null);
/** What a campaign ran for up to the end of a month (never lowered; ads-balance.ts closeMonth). */
async function snapshot(db: D1Database, row: CampaignRow, period: string): Promise<void> {
  if (row.funding !== "balance") return;
  await db
    // With its numbers then (the monthly reports per network: adsReport with a period)
    .prepare(
      `INSERT INTO ad_campaign_period (campaign_id, period, billable_micros, spent_micros, charged_micros, impressions, clicks, conversions, has_numbers) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1)
       ON CONFLICT(campaign_id, period) DO UPDATE SET billable_micros = MAX(billable_micros, ?3), spent_micros = MAX(spent_micros, ?4), charged_micros = MAX(charged_micros, ?5), impressions = MAX(impressions, ?6), clicks = MAX(clicks, ?7), conversions = MAX(conversions, ?8), has_numbers = 1`
    )
    .bind(row.id, period, billable(row), row.spent_micros, row.charged_micros, row.impressions, row.clicks, row.conversions)
    .run();
}

/** Read a campaign's lifetime numbers and settle what it used of its reservation. */
async function syncNumbers(env: AdsEnv, row: CampaignRow, account: AdAccountRow, now: number): Promise<AdStats> {
  // A new month: what it ran for up to the last one, as last read in it
  const last = monthOfIso(row.synced_at);
  if (last && last < monthOfIso(nowIso(now))! && row.funding === "balance") {
    await snapshot(env.DB, row, last);
  }
  const raw = await NETWORKS[row.network].stats(env, account, extOf(row));
  // The account's currency in dollars (ads-fx.ts)
  const s = { ...raw, spendMicros: Math.round(raw.spendMicros * (await usdPerUnit(account.currency))) };
  const cost = gross(row, Math.max(s.spendMicros, row.spent_micros));
  const charged = Math.min(cost, row.reserved_micros);
  const overage = Math.max(0, cost - row.reserved_micros);
  // Today's spend starts from the lifetime spend before the day's first reading (UTC)
  const today = dayOf(now);
  // (after a gap in the readings, from this reading: what came in meanwhile isn't counted as today's)
  const gap = !row.synced_at || Date.parse(row.synced_at) < now - ADS.staleHours * 3600_000;
  const dayStart = row.spend_day === today ? row.spend_day_start_micros : gap ? Math.max(s.spendMicros, row.spent_micros) : row.spent_micros;
  await env.DB.prepare(
    `UPDATE ad_campaign SET spent_micros = MAX(spent_micros, ?), charged_micros = MAX(charged_micros, ?), overage_micros = MAX(overage_micros, ?), impressions = ?, clicks = ?, conversions = ?, synced_at = ?, numbers_at = ?, spend_day = ?, spend_day_start_micros = ?, updated_at = ? WHERE id = ?`
  )
    .bind(Math.max(s.spendMicros, row.spent_micros), charged, overage, s.impressions, s.clicks, s.conversions, nowIso(now), nowIso(now), today, dayStart, nowIso(now), row.id)
    .run();
  // Beside what was transferred to its ad account, in that account's currency
  if (NETWORKS[row.network].prepaid) await env.DB.prepare(`UPDATE ad_transfer SET spent_micros = MAX(spent_micros, ?) WHERE campaign_id = ?`).bind(raw.spendMicros, row.id).run();
  if (overage > 0 && row.overage_micros === 0) console.error("ads: network spent past the reservation", row.id, overage);
  return s;
}

/** One open campaign: numbers, then the rules (cap, end, balance, switches). */
export async function checkCampaign(env: AdsEnv, row: CampaignRow, now = Date.now()): Promise<void> {
  // Never ran, and its close was cut off: the money back now, also when nothing was made at the network
  if (row.status === "stopped" && !row.live) return closeCampaign(env, row, now);
  const account = await accountOf(env.DB, row);
  if (!account || !extOf(row).campaign) return;
  // Nothing may run (the kill switch, ADS_LIVE off, a network closed again: TIKTOK_ADS_OPEN unset): off before its
  // numbers are read, since a report that fails must not keep it running. Read all the same: it may have spent, or run on
  const off = offFor(env, row.network);
  if (row.status === "active" && off) {
    await pauseCampaign(env, row, off, now);
    await syncNumbers(env, row, account, now);
    return;
  }
  // Must be off and may be on (refused, or cut off half-way): off, first of all
  // (this tick's first pass asked already: its answer, or that there is none yet)
  const x = extOf(row);
  const stillOn = x.tried === nowIso(now) ? (x.on && (x.refused || (x.due ? "no answer yet" : ""))) || null : await settleOff(env, row, now);
  if (row.status === "stopped") {
    // Closed (its rest given back) only once it is off there: until then it may spend. A suspended account runs nothing
    if (Date.parse(row.stopped_at || "") <= now - ADS.settleDays * DAY_MS && (!stillOn || account.status === "suspended")) return closeCampaign(env, row, now);
    await syncNumbers(env, row, account, now);
    return;
  }
  if (row.live) await syncNumbers(env, row, account, now);
  const r = (await getCampaign(env.DB, row.company_id, row.id))!;
  // Its start date came: on (when it may run now)
  if (r.status === "paused" && r.pause_reason === "start" && (!r.start_date || r.start_date <= dayOf(now))) {
    const on = await resumeCampaign(env, r, now);
    if (!on.ok) await setRow(env.DB, r.id, { pause_reason: "waiting", last_error: on.error.slice(0, 300) }, ["paused"], now);
    return;
  }
  // The company changed owner: what the old owner paid for stops (the rest goes back to them)
  if ((r.status === "active" || r.status === "paused") && r.user_id) {
    const owner = await env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(r.company_id).first<{ user_id: string }>();
    if (owner && owner.user_id !== r.user_id) return void (await stopCampaign(env, r, "transfer", now));
  }
  if (r.status === "paused" && r.end_date && r.end_date < dayOf(now)) return void (await stopCampaign(env, r, "end", now));
  // The network rejected the ad (read hourly): paused, a strike; 2 within 7 days stop every campaign of the founder
  // (not with the kill switch on: nothing runs, and a review that hangs would only take the tick's time)
  if ((r.status === "active" || r.status === "paused") && !adsKilled(env) && r.pause_reason !== "rejected" && extOf(r).ad && NETWORKS[r.network].review && !(r.reviewed_at && Date.parse(r.reviewed_at) > now - REVIEW_EVERY_MS)) {
    const rev = await NETWORKS[r.network].review!(env, account, extOf(r)).catch((e) => {
      console.error("ads: review status not read", r.id, String((e as Error)?.message || e).slice(0, 200));
      return null;
    });
    // Read or not (a network that keeps erroring is asked again next hour, not every tick)
    await setRow(env.DB, r.id, { reviewed_at: nowIso(now) }, undefined, now);
    if (rev?.rejected) return rejected(env, r, rev.reason || "", now);
  }
  if (r.status !== "active") return;
  // The person held for a review or banned meanwhile (a campaign that was launching then, a pause the network refused, another account of theirs): off
  const person = r.user_id || (await env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(r.company_id).first<{ user_id: string }>())?.user_id;
  if (person) {
    if (await bannedReason(env.DB, person)) return void (await pauseCampaign(env, r, "banned", now));
    if (await holdOf(env.DB, person)) return void (await pauseCampaign(env, r, "review", now));
  }
  // Pricing v3 (billing-cycle.ts): a declined card or the monthly spending limit reached stops ads at once
  if (person && (await billingState(env as Parameters<typeof billingState>[0], person, now))?.adsStop) return void (await pauseCampaign(env, r, "billing", now));
  if (gross(r, r.spent_micros) >= capLine(r)) {
    await stopCampaign(env, r, "cap", now);
    return tell(env, r, "Your ad campaign reached its cap", [`The campaign "${r.name}" on ${AD_NETWORK_LABEL[r.network]} used its total cap (${money(r.total_cap_cents / 100)}) and stopped. What it didn't use goes back to your balance in ${ADS.settleDays} days, once the network's numbers are final.`]);
  }
  // More than 1.5x the daily budget since the UTC day began: paused, support looks
  const todayMicros = r.spend_day === dayOf(now) ? r.spent_micros - r.spend_day_start_micros : 0;
  if (todayMicros > AD_OVERSPEND_X * r.daily_budget_cents * CENT_MICROS) {
    await pauseCampaign(env, r, "overspend", now);
    await alertOwner(env, null, "Ads: a campaign spent over 1.5x its daily budget", `<p>Campaign ${esc(r.id)} (${esc(r.name)}, ${esc(r.network)}, company ${esc(r.company_id)}) spent ${money(todayMicros / MICROS)} today against a daily budget of ${money(r.daily_budget_cents / 100)}. It is paused; resume it from the admin once the network's spend is explained.</p>`);
    return tell(env, r, "Your ad campaign is paused", [`The campaign "${r.name}" on ${AD_NETWORK_LABEL[r.network]} spent more today (${money(todayMicros / MICROS)}) than ${AD_OVERSPEND_X}x its daily budget (${money(r.daily_budget_cents / 100)}). We paused it and check it with the network; you pay at most the campaign's cap, never more.`]);
  }
  if (r.end_date && r.end_date < dayOf(now)) return void (await stopCampaign(env, r, "end", now));
  if (r.user_id && r.funding === "balance") {
    const p = await adProfile(env.DB, r.company_id);
    if (p?.frozen_at) return void (await pauseCampaign(env, r, "frozen", now));
    if ((await balanceOf(env.DB, r.company_id, r.user_id)) < 0) {
      await pauseCampaign(env, r, "wallet", now);
      return tell(env, r, "Your ads are paused", [`The campaign "${r.name}" is paused: what was set aside for the company's ads went below zero. Write to support.`]);
    }
  }
}

/** A network suspended an advertiser (the admin records it): no new account
 *  there for this company or its owner, its account marked, its campaigns
 *  there stopped (what they didn't use goes back after the settle wait). */
export async function recordSuspension(env: AdsEnv, companyId: string, network: AdNetworkId, reason: string, actor: string, now = Date.now()): Promise<{ stopped: number }> {
  const c = await env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(companyId).first<{ user_id: string }>();
  if (!c) throw new Error("No such company");
  const acct = await env.DB.prepare(`SELECT external_id FROM ad_account WHERE company_id = ? AND network = ?`).bind(companyId, network).first<{ external_id: string }>();
  await env.DB.prepare(`INSERT INTO ad_suspension (network, company_id, user_id, external_id, reason, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(network, companyId, c.user_id, acct?.external_id ?? null, reason.slice(0, 300), actor.slice(0, 100), nowIso(now))
    .run();
  await env.DB.prepare(`UPDATE ad_account SET status = 'suspended', updated_at = ? WHERE company_id = ? AND network = ?`).bind(nowIso(now), companyId, network).run();
  const { results } = await env.DB.prepare(`SELECT * FROM ad_campaign WHERE company_id = ? AND network = ? AND status IN ('active', 'paused', 'approved')`).bind(companyId, network).all<CampaignRow>();
  let stopped = 0;
  for (const row of results ?? []) {
    // (a suspended account may refuse every call: stopped here all the same, the money settles as usual)
    if ((await stopCampaign(env, row, "admin", now)).ok) stopped++;
  }
  // The person behind it: every other campaign paused, Tier 0 until a person reviews it
  await holdAndStop(env, c.user_id, "suspended", `${AD_NETWORK_LABEL[network]} suspended or warned this advertiser: ${reason}`, now);
  return { stopped };
}

const esc = (s: string) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** Pause every running or paused campaign of a founder (every company they
 *  own, and what they paid for elsewhere), with why. Returns how many. */
export async function stopFounderAds(env: AdsEnv, userId: string, reason: string, now = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare(`SELECT * FROM ad_campaign WHERE status IN ('active', 'paused') AND (user_id = ?1 OR company_id IN (SELECT id FROM "company" WHERE user_id = ?1))`)
    .bind(userId)
    .all<CampaignRow>();
  let n = 0;
  for (const row of results ?? []) {
    try {
      if (row.status === "active") await pauseCampaign(env, row, reason, now);
      // Already paused: the reason says why it can't be resumed now; one only support resumes (overspend,
      // rejected) or a start date stays (the hold blocks a resume anyway)
      else if (!ADMIN_ONLY_RESUME.has(row.pause_reason || "") && row.pause_reason !== "start" && row.pause_reason !== "landing") await setRow(env.DB, row.id, { pause_reason: reason }, ["paused"], now);
      n++;
    } catch (e) {
      console.error("ads: campaign not paused", row.id, String((e as Error)?.message || e).slice(0, 200));
    }
  }
  return n;
}

/** An automatic stop (a dispute, a fraud warning, a network's suspension, rejected ads):
 *  Tier 0 until a person clears it, every campaign paused, an admin and the founder told. */
export async function holdAndStop(env: AdsEnv, userId: string, reason: "dispute" | "fraud" | "suspended" | "strikes" | "banned" | "review", detail: string, now = Date.now()): Promise<number> {
  const isNew = await placeHold(env.DB, userId, detail, now);
  const n = await stopFounderAds(env, userId, reason, now);
  if (isNew) {
    await alertOwner(env, null, `Ads: a founder's ads stopped (${reason})`, `<p>User ${esc(userId)}: ${esc(detail)}. ${n} campaigns paused; they stay at Tier 0 until an admin clears the hold (ads hold-clear).</p>`);
    const any = await env.DB.prepare(`SELECT * FROM ad_campaign WHERE company_id IN (SELECT id FROM "company" WHERE user_id = ?) ORDER BY updated_at DESC LIMIT 1`).bind(userId).first<CampaignRow>();
    if (any) await tell(env, any, "Your ads are paused for a review", [`Every ad campaign of yours is paused: ${PAUSE_TEXT[reason] || detail}. We look at it and email you. ${STOPPING_TEXT}`]);
  }
  return n;
}

/** A wallet payment disputed at the bank while its founder moved usage credit
 *  to ads (ads-balance.ts payCampaign): their ads stop and wait for a person; lost, they are
 *  banned from ads. Before the wallet books it (stripe.ts): a redelivery after
 *  a person cleared it does nothing. */
export async function walletDispute(env: AdsEnv, d: { id: string; payment: string; lost: boolean }, now = Date.now()): Promise<void> {
  const who = await env.DB.prepare(
    `SELECT l.user_id, EXISTS (SELECT 1 FROM wallet_ledger x WHERE x.ref = 'dispute:' || ?2) AS seen FROM wallet_ledger l
      WHERE l.ref = 'pi:' || ?1 AND EXISTS (SELECT 1 FROM ad_topup t WHERE t.user_id = l.user_id AND t.method = 'wallet' AND t.amount_cents > t.refunded_cents)`
  )
    .bind(d.payment, d.id)
    .first<{ user_id: string; seen: number }>();
  if (!who) return;
  if (!d.lost) {
    if (!who.seen) await holdAndStop(env, who.user_id, "dispute", `a payment for usage credit is disputed at the bank (${d.id}), and credit was moved to ads`, now);
    return;
  }
  const why = `a lost dispute on usage credit that paid for ads (${d.id})`;
  // A person lifted the ban for this dispute: Stripe sending it again doesn't ban them again
  if (await env.DB.prepare(`SELECT 1 AS x FROM ad_ban WHERE user_id = ? AND reason = ? AND lifted_at IS NOT NULL`).bind(who.user_id, why).first()) return;
  await banPerson(env.DB, who.user_id, why, "stripe", now);
  for (const u of await linkedUsers(env.DB, who.user_id)) await holdAndStop(env, u, "banned", `banned from ads: a lost dispute (${d.id})`, now);
}

/** Founders whose ads run while a payment for their balance is disputed and nobody was told (a person who cleared a
 *  hold after the dispute was booked has seen it). */
async function openDisputes(env: AdsEnv, now: number): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT d.user_id, substr(d.ref, 9) AS id FROM wallet_ledger d JOIN ad_campaign a ON a.user_id = d.user_id
      WHERE d.kind = 'dispute' AND d.ref LIKE 'dispute:%' AND a.funding = 'balance' AND (a.status = 'active' OR (a.status IN ('approved', 'paused') AND a.reserved_micros > 0 AND COALESCE(a.pause_reason, '') != 'dispute'))
        AND NOT EXISTS (SELECT 1 FROM wallet_ledger w WHERE w.ref = 'dispute_won:' || substr(d.ref, 9))
        AND NOT EXISTS (SELECT 1 FROM ad_hold h WHERE h.user_id = d.user_id AND (h.cleared_at IS NULL OR h.cleared_at >= d.created_at))
      LIMIT 20`
  ).all<{ user_id: string; id: string }>();
  for (const r of results ?? []) await holdAndStop(env, r.user_id, "dispute", `a payment for usage credit is disputed at the bank (${r.id}), and credit was moved to ads`, now);
}

/** The network rejected a campaign's ad: paused, a strike; 2 strikes within 7 days stop the founder. */
async function rejected(env: AdsEnv, r: CampaignRow, why: string, now: number): Promise<void> {
  if (r.status === "active") await pauseCampaign(env, r, "rejected", now);
  else await setRow(env.DB, r.id, { pause_reason: "rejected" }, ["paused"], now);
  await setRow(env.DB, r.id, { last_error: `Rejected by ${AD_NETWORK_LABEL[r.network]}${why ? `: ${why}` : ""}`.slice(0, 500) }, undefined, now);
  const user = r.user_id || (await env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(r.company_id).first<{ user_id: string }>())?.user_id;
  if (!user) return;
  if (!(await recordStrike(env.DB, { userId: user, companyId: r.company_id, campaignId: r.id, network: r.network, detail: why }, now))) return;
  await tell(env, r, "Your ad was rejected", [`${AD_NETWORK_LABEL[r.network]} rejected the ad of "${r.name}"${why ? ` (${why})` : ""}. It is paused. Ask your AI to change it and propose a new campaign; ${AD_STRIKES} rejections within ${AD_STRIKE_DAYS} days pause all your ads for a review.`]);
  if ((await strikesSince(env.DB, user, AD_STRIKE_DAYS, now)) >= AD_STRIKES) await holdAndStop(env, user, "strikes", `${AD_STRIKES} ads rejected within ${AD_STRIKE_DAYS} days`, now);
}

/** The ads service of a company ends (the founder, us, the company deleted):
 *  every campaign stops, what isn't used goes back once they
 *  closed (returnUnused). Returns how many stopped. */
export async function endCompanyAds(env: AdsEnv, companyId: string, reason: string, now = Date.now()): Promise<number> {
  await markEnded(env.DB, companyId, reason, now);
  const { results } = await env.DB.prepare(`SELECT * FROM ad_campaign WHERE company_id = ? AND status IN ('draft', 'proposed', 'approved', 'active', 'paused')`).bind(companyId).all<CampaignRow>();
  let n = 0;
  for (const row of results ?? []) {
    try {
      if ((await stopCampaign(env, row, "ended", now)).ok) n++;
    } catch (e) {
      // Not stopped (a network that refuses is no error: the ticks go on with it): the tick tries again
      await setRow(env.DB, row.id, { pause_reason: "ended", last_error: String((e as Error)?.message || e).slice(0, 300) }, ["active", "paused"], now);
    }
  }
  return n;
}

/** An ownership transfer (mcp-members.ts): every campaign the old owner
 *  confirmed or paid for stops (the rest of its reservation back to them),
 *  and approvals not launched are drafts again. */
export async function stopForTransfer(env: AdsEnv, companyId: string, now = Date.now()): Promise<number> {
  const { results: waiting } = await env.DB.prepare(`SELECT * FROM ad_campaign WHERE company_id = ? AND status = 'approved' AND reserved_micros = 0`).bind(companyId).all<CampaignRow>();
  for (const r of waiting ?? []) await recoverHold(env.DB, r);
  await env.DB.prepare(`UPDATE ad_campaign SET status = 'draft', card_id = NULL, approved_at = NULL, approved_by = NULL, updated_at = ? WHERE company_id = ? AND status IN ('proposed', 'approved') AND reserved_micros = 0`).bind(nowIso(now), companyId).run();
  const { results } = await env.DB.prepare(`SELECT * FROM ad_campaign WHERE company_id = ? AND status IN ('active', 'paused', 'approved')`).bind(companyId).all<CampaignRow>();
  let n = 0;
  let failed = 0;
  for (const row of results ?? []) {
    try {
      if ((await stopCampaign(env, row, "transfer", now)).ok) n++;
    } catch (e) {
      failed++;
      console.error("ads: transfer stop failed", row.id, String((e as Error)?.message || e).slice(0, 200));
    }
  }
  // The cron stops the rest (its owner check)
  if (failed) throw new Error(`${failed} ad campaigns not stopped yet`);
  return n;
}

/** Why nothing may run at a network now: the kill switch, ADS_LIVE off, or the network closed again (TIKTOK_ADS_OPEN unset). */
const offFor = (env: AdsEnv, network: AdNetworkId): "kill" | "waiting" | null => (adsKilled(env) ? "kill" : !adsLive(env) || NETWORKS[network].pausedOnly?.(env) ? "waiting" : null);

// The tick's time and calls. Cloudflare ends a cron's worker after 15 minutes, and gives one 10,000 subrequests and 6
// connections waiting for an answer, shared with the other jobs of the same cron (worker.ts)
/** The first pass starts no call at a network after this (a call ends within 2 minutes) */
const OFF_FOR_MS = 4 * 60_000;
/** ... nor more than this many campaigns in all (about 9 subrequests each) */
const OFF_PER_TICK = 600;
/** The numbers are read until this long after the tick began (and for at least this long): the rest of the tick has its time too */
const READ_UNTIL_MS = 10 * 60_000;
const READ_AT_LEAST_MS = 2 * 60_000;

/** Before anything else in the tick: everything that must be off and may be on is asked off, the networks side by side
 *  (one call at a time each: 5 of the 6 connections at most), so one that hangs or a long queue holds up no other. What
 *  may not run is paused on its row first, all of it at once. Each attempt is on the row (ext.tried) before its call:
 *  the longest not tried goes first, also after a tick that was cut off, and of two ticks one asks. What is left over is
 *  first in the next tick, and told (ext.due). */
async function switchOffFirst(env: AdsEnv, now: number, began: number): Promise<void> {
  for (const network of AD_NETWORKS) {
    const why = offFor(env, network);
    if (why)
      await env.DB.prepare(
        `UPDATE ad_campaign SET status = 'paused', pause_reason = ?1, updated_at = ?2, ext = CASE WHEN json_extract(ext, '$.on') IS NULL THEN json_set(ext, '$.on', ?3) ELSE ext END
          WHERE network = ?4 AND status = 'active' AND json_extract(ext, '$.campaign') IS NOT NULL`
      )
        .bind(why, nowIso(now), onMark("on", now), network)
        .run();
  }
  await markDue(env.DB, now);
  // (a launch cut off while it was switched on, too: maybeOn)
  const cutOff = nowIso(now - 15 * 60_000);
  const { results } = await env.DB.prepare(
    `SELECT id, company_id, network, json_extract(ext, '$.tried') AS tried FROM ad_campaign
      WHERE (status IN ('approved', 'paused', 'stopped') AND json_extract(ext, '$.on') IS NOT NULL AND json_extract(ext, '$.campaign') IS NOT NULL) OR (status = 'launching' AND live = 1 AND updated_at < ?1)
      ORDER BY COALESCE(json_extract(ext, '$.tried'), '')`
  )
    .bind(cutOff)
    .all<{ id: string; company_id: string; network: AdNetworkId; tried: string | null }>();
  let asked = 0;
  let left = 0;
  const lane = async (network: AdNetworkId) => {
    for (const r of (results ?? []).filter((x) => x.network === network)) {
      if (asked >= OFF_PER_TICK || Date.now() > began + OFF_FOR_MS) {
        left++;
        continue;
      }
      asked++;
      try {
        const mine = await env.DB.prepare(`UPDATE ad_campaign SET ext = json_set(ext, '$.tried', ?2) WHERE id = ?1 AND json_extract(ext, '$.tried') IS ?3`).bind(r.id, nowIso(now), r.tried).run();
        if (!mine.meta?.changes) continue;
        // As it is now: its turn may come minutes after the list was read
        const row = await getCampaign(env.DB, r.company_id, r.id);
        if (row?.status === "launching") {
          if (row.live && row.updated_at < cutOff) await maybeOn(env, row, "The launch was interrupted; launch it again.", now);
        } else if (row) await settleOff(env, row, now);
      } catch (e) {
        console.error("ads: not switched off", r.id, String((e as Error)?.message || e).slice(0, 200));
      }
    }
  };
  await Promise.all(AD_NETWORKS.map(lane));
  if (left) console.error("ads: must be off, asked next tick:", left);
}

/** Every 15 minutes (worker.ts): first what must be off (switchOffFirst), then the open campaigns' numbers and rules. */
export async function adsTick(env: AdsEnv, now = Date.now()): Promise<{ checked: number; failed: number }> {
  const began = Date.now();
  // What the last tick couldn't switch off is told, beside the rest: neither a network nor the mail holds the switch up
  const told = tellStillOn(env, now).catch((e) => console.error("ads: refused offs not told", String((e as Error)?.message || e).slice(0, 200)));
  await switchOffFirst(env, now, began);
  // A launch cut off half-way (the worker stopped): approved again, to go on where it stopped
  await env.DB.prepare(`UPDATE ad_campaign SET status = 'approved', last_error = 'The launch was interrupted; launch it again.', updated_at = ?1 WHERE status = 'launching' AND live = 0 AND updated_at < ?2`)
    .bind(nowIso(now), nowIso(now - 15 * 60_000))
    .run();
  // Money that left the founder's balance for a launch cut off before its row knew: recorded now (shown, counted, given back)
  const { results: unseen } = await env.DB.prepare(`SELECT a.* FROM ad_campaign a WHERE a.status IN ('draft', 'proposed', 'approved') AND a.reserved_micros = 0 AND EXISTS (SELECT 1 FROM ad_balance_ledger l WHERE l.ref = 'reserve:' || a.id) LIMIT 20`).all<CampaignRow>();
  for (const row of unseen ?? []) await recoverHold(env.DB, row).catch((e) => console.error("ads: reservation not recorded", row.id, String((e as Error)?.message || e).slice(0, 200)));
  // Paid for and not launched within the approval's day (the network kept refusing it): stopped, the money back, the owner told
  // (a video the network still processes has its own wait, below)
  const { results: stuck } = await env.DB.prepare(`SELECT * FROM ad_campaign WHERE status = 'approved' AND reserved_micros > 0 AND funding = 'balance' AND COALESCE(approved_at, updated_at) < ? AND json_extract(ext, '$.wait') IS NULL LIMIT 20`).bind(nowIso(now - ADS.approvalHours * 3600_000)).all<CampaignRow>();
  for (const row of stuck ?? []) {
    const r = await stopCampaign(env, row, "launch", now).catch((e) => ({ ok: false as const, error: String((e as Error)?.message || e) }));
    if (!r.ok) console.error("ads: unlaunched campaign not stopped", row.id, r.error.slice(0, 200));
    else await tell(env, row, "Your ad campaign didn't start", [`The campaign "${row.name}" on ${AD_NETWORK_LABEL[row.network]} couldn't be launched within a day of your approval, so we stopped it. ${row.live ? `Its money goes back to your balance in ${ADS.settleDays} days, less what the network counted, if anything.` : "Nothing was spent: its money goes back to your balance."} Ask your AI to propose it again.`]).catch(() => {});
  }
  // A dispute booked while a campaign was being paid (walletDispute looked just before): seen here, once per dispute
  await openDisputes(env, now).catch((e) => console.error("ads: disputes not checked", String((e as Error)?.message || e).slice(0, 200)));
  // Approved, its confirmation email not sent yet: sent, then launched (within the approval's 24 hours)
  const { results: unconfirmed } = await env.DB.prepare(
    `SELECT a.*, p.id AS approval_id FROM ad_campaign a JOIN ad_approval p ON p.campaign_id = a.id AND p.spec_hash = a.spec_hash
      WHERE a.status = 'approved' AND a.reserved_micros = 0 AND p.emailed_at IS NULL AND a.approved_at > ?
        AND p.id = (SELECT MAX(id) FROM ad_approval q WHERE q.campaign_id = a.id AND q.spec_hash = a.spec_hash) LIMIT 20`
  )
    .bind(nowIso(now - ADS.approvalHours * 3600_000))
    .all<CampaignRow & { approval_id: number }>();
  // Launches from the tick don't wait for a network's processing (one read; the next tick reads again)
  const launchEnv: AdsEnv = { ...env, adsPollMs: 0 };
  for (const row of unconfirmed ?? []) {
    const sent = await sendApprovalEmail(env as any, { approvalId: row.approval_id, companyId: row.company_id, campaignName: row.name, lines: cardLines(row), capUsd: money(row.total_cap_cents / 100) }).catch(() => false);
    if (sent) await launchCampaign(launchEnv, row.company_id, row.id, now).catch(() => {});
  }
  // Money reserved for a launch that never finished, for an owner who isn't the owner any more: back to them.
  // And what should have stopped when the service ended and didn't (also when the service goes on since: a restored company)
  const { results: orphaned } = await env.DB.prepare(
    `SELECT a.*, CASE WHEN p.ended_at IS NOT NULL OR a.pause_reason = 'ended' THEN 'ended' ELSE 'transfer' END AS why FROM ad_campaign a LEFT JOIN "company" c ON c.id = a.company_id LEFT JOIN ad_profile p ON p.company_id = a.company_id
      WHERE (a.status = 'approved' AND a.reserved_micros > 0 AND a.user_id IS NOT NULL AND (c.user_id IS NULL OR a.user_id != c.user_id))
         OR (p.ended_at IS NOT NULL AND a.status IN ('approved', 'active', 'paused'))
         OR (a.pause_reason = 'ended' AND a.status IN ('active', 'paused'))
      LIMIT 50`
  ).all<CampaignRow & { why: string }>();
  for (const row of orphaned ?? []) await stopCampaign(env, row, row.why, now).catch((e) => console.error("ads: orphaned reservation not released", row.id, String((e as Error)?.message || e).slice(0, 200)));
  // Reports undecided after 24 hours: their campaigns paused meanwhile (ads-notice.ts); before the campaigns' reads
  await noticeTick(env, now).catch((e) => console.error("ads: notices not handled", String((e as Error)?.message || e).slice(0, 200)));
  // What ran or has to start or close first, then what never ran; in each, the longest not tried first
  const { results } = await env.DB.prepare(
    `SELECT * FROM ad_campaign WHERE status IN ('active', 'paused', 'stopped')
      ORDER BY CASE WHEN status = 'paused' AND live = 0 AND NOT (COALESCE(pause_reason, '') = 'start' AND COALESCE(start_date, '') <= ?1) THEN 1 ELSE 0 END, MAX(COALESCE(synced_at, ''), COALESCE(json_extract(ext, '$.read'), '')) LIMIT ?2`
  )
    .bind(dayOf(now), ADS.perTick)
    .all<CampaignRow>();
  let checked = 0;
  let failed = 0;
  const readUntil = Math.max(began + READ_UNTIL_MS, Date.now() + READ_AT_LEAST_MS);
  for (const row of results ?? []) {
    if (Date.now() > readUntil) {
      console.error("ads: out of time, read next tick:", (results ?? []).length - checked - failed);
      break;
    }
    try {
      // Before its calls: when one hangs and the tick is cut off, the next tick starts with another
      await env.DB.prepare(`UPDATE ad_campaign SET ext = json_set(ext, '$.read', ?2) WHERE id = ?1`).bind(row.id, nowIso(now)).run();
      await checkCampaign(env, row, now);
      checked++;
    } catch (e) {
      failed++;
      const msg = String((e as Error)?.message || e).slice(0, 400);
      // A new month: the last one's numbers as last read kept first (else its report would count them from zero)
      const last = monthOfIso(row.synced_at);
      if (last && last < monthOfIso(nowIso(now))! && row.funding === "balance") await snapshot(env.DB, row, last).catch(() => null);
      await env.DB.prepare(`UPDATE ad_campaign SET last_error = ?, synced_at = ?, updated_at = ? WHERE id = ?`).bind(msg, nowIso(now), nowIso(now), row.id).run();
      console.error("ads: check failed", row.id, msg);
      // Running, and its spend unread for too long: off, since nothing else would stop it
      const seen = Date.parse(row.numbers_at || row.launched_at || "") || 0;
      if (row.status === "active" && row.live && seen < now - ADS.staleHours * 3600_000) {
        await pauseCampaign(env, row, "stale", now).catch((err) => console.error("ads: stale campaign not paused", row.id, String((err as Error)?.message || err).slice(0, 200)));
      }
    }
  }
  // A transfer to TikTok cut off while it was asked: an admin looks whether it arrived
  await cutOffTransfers(env, now).catch((e) => console.error("ads: transfers not checked", String((e as Error)?.message || e).slice(0, 200)));
  // After the spend checks: a video the network was still processing, the launch going on where it stopped (up to
  // ADS_VIDEO_WAIT_HOURS; then stopped, its reservation back, the owner told), within a time budget per tick
  const until = Date.now() + ADS_VIDEO_TICK_MS;
  const { results: processing } = await env.DB.prepare(`SELECT * FROM ad_campaign WHERE status = 'approved' AND reserved_micros > 0 AND json_extract(ext, '$.wait') IS NOT NULL ORDER BY updated_at LIMIT 20`).all<CampaignRow>();
  for (const row of processing ?? []) {
    if (Date.now() > until) break;
    const { wait, ...rest } = extOf(row);
    if ((Date.parse(wait || "") || now) < now - ADS_VIDEO_WAIT_HOURS * 3600_000) {
      const why = `${AD_NETWORK_LABEL[row.network]} didn't finish processing the video in ${ADS_VIDEO_WAIT_HOURS} hours. Export it again as MP4 (H.264) and propose a new campaign with it.`;
      if (await setRow(env.DB, row.id, { ext: JSON.stringify(rest) }, ["approved"], now)) await endForVideo(env, (await getCampaign(env.DB, row.company_id, row.id))!, why, now);
      continue;
    }
    // On a network not open yet only an admin starts a launch (the paused test): it goes on as theirs, and stays paused (pausedOnly)
    const as: AdsEnv = NETWORKS[row.network].pausedOnly?.(env) ? { ...launchEnv, adsAdmin: true } : launchEnv;
    await launchCampaign(as, row.company_id, row.id, now).catch((e) => console.error("ads: video launch not continued", row.id, String((e as Error)?.message || e).slice(0, 200)));
  }
  await told;
  await tellStillOn(env, now).catch((e) => console.error("ads: refused offs not told", String((e as Error)?.message || e).slice(0, 200)));
  // Landing pages (read hourly; a few per tick, the longest unread first: they render in-process)
  await landingTick(env, now).catch((e) => console.error("ads: landing pages not read", String((e as Error)?.message || e).slice(0, 200)));
  // What no campaign has reserved goes back to the founder's balance (a return cut off, a former owner's)
  await sweepUnused(env as BalanceEnv, now).catch((e) => console.error("ads: unused money not swept", String((e as Error)?.message || e).slice(0, 200)));
  return { checked, failed };
}

/** The landing pages due (landingsDue): a running campaign whose page changed materially since approval is paused until
 *  the page is back or a person accepts it; one paused for it is read again (back as approved: the founder may resume it). */
async function landingTick(env: AdsEnv, now: number): Promise<void> {
  if (!env.adsPageFetch) return;
  for (const id of await landingsDue(env.DB, now)) {
    const r = await env.DB.prepare(`SELECT * FROM ad_campaign WHERE id = ?`).bind(id).first<CampaignRow>();
    if (!r) continue;
    const land = await checkLanding(env, r, now).catch((e) => {
      console.error("ads: landing page not checked", r.id, String((e as Error)?.message || e).slice(0, 200));
      return null;
    });
    if (!land?.changed) continue;
    // As it is now (the reading took a while: a pause or stop meanwhile stays as it is)
    const cur = await env.DB.prepare(`SELECT * FROM ad_campaign WHERE id = ?`).bind(id).first<CampaignRow>();
    if (cur?.status !== "active") continue;
    try {
      await pauseCampaign(env, cur, "landing", now);
    } catch (e) {
      console.error("ads: landing pause failed", r.id, String((e as Error)?.message || e).slice(0, 200));
      continue;
    }
    await alertOwner(env, null, "Ads: a landing page changed", `<p>Campaign ${esc(r.id)} (${esc(r.name)}, company ${esc(r.company_id)}): ${esc(land.why || "")}. It is paused; admin landing-accept takes the page as it is now.</p>`);
    await tell(env, r, "Your ad campaign is paused", [`The page the campaign "${r.name}" leads to changed after you approved it: ${land.why}. We paused it (the networks treat a changed landing page as cloaking). Change the page back and ask your AI to resume it, or propose a new campaign for the new page.`]);
  }
}

/** An email to the company's owner (at most once a day per campaign and subject). */
async function tell(env: AdsEnv, row: CampaignRow, subject: string, body: string[]): Promise<void> {
  if (!env.RESEND_API_KEY || !(await reserveDailyCap(env.DB, "usage_email"))) return;
  const u = await env.DB.prepare(`SELECT u.email, u.brand, c.name FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(row.company_id).first<{ email: string | null; brand: string | null; name: string }>();
  if (!u?.email) return;
  await sendPlatformEmail(env.RESEND_API_KEY, { to: u.email, subject: `${subject} (${u.name})`, text: ["Hi,", "", ...body, "", brandOf(u.brand).name].join("\n"), brand: brandOf(u.brand) }, `ads-${row.id}-${subject.length}-${dayOf(Date.now())}`).catch(() => false);
}

// ---------- Images from the company's files ----------

/** An image the founder approved, as approved: a file changed since stops the launch. */
async function approvedImage(env: AdsEnv, companyId: string, ref: AdImageRef | undefined): Promise<AdImage | null> {
  if (!ref) return null;
  const x = await loadImage(env, companyId, ref.path);
  if ("error" in x) return null;
  if (ref.sha256 && (await sha256Hex(x.bytes)) !== ref.sha256) throw new Error(`The image ${ref.path} changed after the founder approved it: propose the campaign again.`);
  return x;
}

const MAX_IMAGE = 8 * 1024 * 1024;
/** An image for an ad: a company file (R2), else an image document (an
 *  uploaded .jpg or .png becomes a document: read in the company's DO). */
export async function loadImage(env: AdsEnv, companyId: string, path: string): Promise<AdImage | { error: string }> {
  const name = String(path).split("/").pop() || "image";
  const files = env.FILES ? new ScopedFiles({ bucket: env.FILES, db: env.DB, companies: env.COMPANY_DO, companyId, tier: "paid", scope: { kind: "company" } }) : null;
  const got = files ? await files.get(String(path)).catch(() => null) : null;
  if (!got) {
    let doc: { contentType: string; base64: string } | null = null;
    try {
      doc = env.adsDocs
        ? env.adsDocs(String(path))
        : env.COMPANY_DO
          ? await (companyDo({ DB: env.DB, COMPANY_DO: env.COMPANY_DO }, companyId) as unknown as { socialMedia(p: string): Promise<{ contentType: string; base64: string } | null> }).socialMedia(String(path))
          : null;
    } catch {}
    if (!doc) return { error: `No image ${path} in the company's files or documents (listFiles; uploadLink adds one).` };
    if (!/^image\/(jpeg|png)/.test(doc.contentType)) return { error: "a JPEG or PNG." };
    const bytes = Uint8Array.from(atob(doc.base64), (c) => c.charCodeAt(0));
    if (bytes.byteLength > MAX_IMAGE) return { error: "larger than 8 MB." };
    return { bytes, contentType: doc.contentType, name };
  }
  if (got.size > MAX_IMAGE) return { error: "larger than 8 MB." };
  if (!/^image\/(jpeg|png)/.test(got.contentType)) return { error: "a JPEG or PNG." };
  const bytes = new Uint8Array(await new Response(got.body).arrayBuffer());
  return { bytes, contentType: got.contentType, name };
}

// ---------- Videos from the company's files ----------

const VIDEO_TYPES: Record<string, string> = { mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime" };
const MB = 1024 * 1024;
const mbText = (n: number) => (n >= 1024 * MB ? `${Math.round((n / (1024 * MB)) * 10) / 10} GB` : `${n >= 10 * MB ? Math.round(n / MB) : (n / MB).toFixed(1)} MB`);
const companyFiles = (env: AdsEnv, companyId: string) => (env.FILES ? new ScopedFiles({ bucket: env.FILES, db: env.DB, companies: env.COMPANY_DO, companyId, tier: "paid", scope: { kind: "company" } }) : null);
/** MP4 or MOV, by the file's type or else its name */
const videoType = (contentType: string, path: string) => {
  const t = contentType.split(";")[0].trim().toLowerCase();
  return Object.values(VIDEO_TYPES).includes(t) ? t : VIDEO_TYPES[(path.match(/\.([a-z0-9]{2,4})$/i)?.[1] || "").toLowerCase()] || null;
};
const CODEC_NAME: Record<string, string> = { avc1: "H.264", avc3: "H.264", hvc1: "HEVC (H.265)", hev1: "HEVC (H.265)", av01: "AV1", vp09: "VP9", mp4v: "MPEG-4 Part 2", apcn: "ProRes", apch: "ProRes", apcs: "ProRes", ap4h: "ProRes" };

/** SHA-256 of bytes written in order, without holding them (DigestStream
 *  in Workers; one joined buffer where that isn't available, e.g. Node). */
function sha256Writer() {
  const DS = (crypto as any).DigestStream;
  const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
  if (typeof DS === "function") {
    const ds = new DS("SHA-256");
    const w = ds.getWriter();
    return { write: (b: Uint8Array) => w.write(b) as Promise<void>, done: async () => (await w.close(), hex(await ds.digest)) };
  }
  const parts: Uint8Array[] = [];
  return {
    write: async (b: Uint8Array) => void parts.push(b),
    done: async () => {
      const all = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
      let o = 0;
      for (const p of parts) all.set(p, (o += p.byteLength) - p.byteLength);
      return sha256Hex(all);
    }
  };
}
async function sha256OfStream(body: ReadableStream<Uint8Array>): Promise<string> {
  const h = sha256Writer();
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) await h.write(chunk);
  return h.done();
}
/** One read of a file, in order: read(offset, length) at offsets that never
 *  go back (what mp4Details asks), every byte passed once to onBytes as it
 *  arrives; drain() reads the rest. Only the asked bytes are held. */
function forwardReader(body: ReadableStream<Uint8Array>, onBytes: (b: Uint8Array) => Promise<void>) {
  const reader = body.getReader();
  let pos = 0;
  let buf = new Uint8Array(0);
  let ended = false;
  const pull = async (): Promise<boolean> => {
    if (ended) return false;
    const { done, value } = await reader.read();
    if (done || !value) return !(ended = true);
    await onBytes(value);
    const next = new Uint8Array(buf.byteLength + value.byteLength);
    next.set(buf);
    next.set(value, buf.byteLength);
    buf = next;
    return true;
  };
  return {
    async read(offset: number, length: number): Promise<Uint8Array> {
      if (offset < pos) throw new Error("forwardReader: a read went back");
      // Skip to the offset, keeping nothing before it
      while (pos + buf.byteLength < offset) {
        pos += buf.byteLength;
        buf = new Uint8Array(0);
        if (!(await pull())) return new Uint8Array(0);
      }
      buf = buf.subarray(offset - pos);
      pos = offset;
      while (buf.byteLength < length && (await pull()));
      return buf.slice(0, Math.min(length, buf.byteLength));
    },
    async drain(): Promise<void> {
      buf = new Uint8Array(0);
      while (await pull()) buf = new Uint8Array(0);
    },
    cancel: () => reader.cancel().catch(() => {})
  };
}
async function readRange(files: ScopedFiles, path: string, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
  const f = await files.get(path, { range: { offset, length } });
  if (!f) throw new Error(`The video ${path} is gone from the company's files.`);
  return new Uint8Array(await new Response(f.body).arrayBuffer());
}

const codecNames = (codecs: string[]) => [...new Set(codecs.map((c) => (CODEC_NAME[c] || c).replace(" (H.265)", "")))].join(" or ");

/** What a network takes of a video, in a few words (the tool's description) */
export function videoSpecText(network: AdNetworkId): string {
  const r = NETWORKS[network].video;
  // A company file is at most MAX_FILE_BYTES, whatever the network takes
  return r ? `MP4 or MOV${r.codecs ? ` (${codecNames(r.codecs)})` : ""}, ${r.shapes.map((x) => x.name).join(" or ")}, at least ${r.minWidth}x${r.minHeight}, ${r.minSeconds} to ${r.maxSeconds} seconds, up to ${mbText(Math.min(r.maxBytes, MAX_FILE_BYTES))}` : "";
}

/** A video for an ad: a company file (MP4 or MOV) checked against the
 *  network's published specs (NETWORKS[network].video: codec, size, length,
 *  shape, pixels), with its bytes' SHA-256 for the approval. */
export async function draftVideo(env: AdsEnv, companyId: string, path: string, network: AdNetworkId): Promise<AdVideoRef | { error: string }> {
  const rules = NETWORKS[network].video;
  const label = AD_NETWORK_LABEL[network];
  if (!rules) return { error: `${label} takes no video from here.` };
  const files = companyFiles(env, companyId);
  if (!files) return { error: "the company's files aren't available here." };
  try {
    // One read: measured and hashed from the same bytes (a file replaced meanwhile can't mix two versions)
    const f = await files.get(path);
    if (!f) return { error: "no such file in the company's files (listFiles; uploadLink adds one: the founder uploads the video there)." };
    const refuse = async (error: string) => {
      await f.body.cancel().catch(() => {});
      return { error };
    };
    if (!videoType(f.contentType, path)) return refuse(`${label} takes MP4 or MOV videos; this is ${f.contentType || "another kind of file"}.`);
    if (f.size > rules.maxBytes) return refuse(`it is ${mbText(f.size)}; ${label} takes videos up to ${mbText(rules.maxBytes)} from here.`);
    const h = sha256Writer();
    const rd = forwardReader(f.body, (b) => h.write(b));
    const d = await mp4Details((o, l) => rd.read(o, l), f.size).catch(() => null);
    const no = async (error: string) => {
      await rd.cancel();
      return { error };
    };
    if (!d?.seconds || !d.width || !d.height) return no("its length and picture size can't be read: export it again as MP4 (H.264) and upload that.");
    if (rules.codecs && d.codec && !rules.codecs.includes(d.codec)) return no(`it is encoded as ${CODEC_NAME[d.codec] || d.codec}; ${label} takes ${codecNames(rules.codecs)}: export it again as MP4 (H.264).`);
    const secs = Math.round(d.seconds * 10) / 10;
    if (d.seconds < rules.minSeconds || d.seconds > rules.maxSeconds) return no(`it is ${secs} seconds long; ${label} takes ${rules.minSeconds} to ${rules.maxSeconds} seconds.`);
    // The network's shape ranges, 1% off allowed at their ends
    const r = d.width / d.height;
    if (!rules.shapes.some((x) => r >= x.min * 0.99 && r <= x.max * 1.01)) return no(`it is ${d.width}x${d.height}; ${label} takes ${rules.shapes.map((x) => x.name).join(" or ")}.`);
    if (d.width < rules.minWidth || d.height < rules.minHeight) return no(`it is ${d.width}x${d.height}; ${label} takes at least ${rules.minWidth}x${rules.minHeight}.`);
    // The approval is for these bytes: a file changed later isn't launched
    await rd.drain();
    return { path, sha256: await h.done(), size: f.size, seconds: secs, width: d.width, height: d.height };
  } catch (e) {
    if (e instanceof FilesError) return { error: e.message };
    throw e;
  }
}

/** A video the founder approved, as approved: read in order (its last part
 *  only when every byte matched), or a link once the whole file matched. */
async function approvedVideo(env: AdsEnv, companyId: string, ref: AdVideoRef): Promise<AdVideo> {
  const files = companyFiles(env, companyId);
  const info = files ? await files.head(ref.path) : null;
  const changed = () => new Error(`The video ${ref.path} changed after the founder approved it: propose the campaign again.`);
  if (!files || !info) throw new Error(`The video ${ref.path} is gone from the company's files: propose the campaign again.`);
  if (info.size !== ref.size) throw changed();
  return {
    name: ref.path.split("/").pop() || "video.mp4",
    contentType: videoType(info.contentType, ref.path) || "video/mp4",
    size: ref.size,
    async *parts(partBytes: number) {
      const h = sha256Writer();
      for (let off = 0; off < ref.size; off += partBytes) {
        const b = await readRange(files, ref.path, off, Math.min(partBytes, ref.size - off));
        await h.write(b);
        if (off + partBytes >= ref.size && (await h.done()) !== ref.sha256) throw changed();
        yield b;
      }
    },
    async link() {
      // The whole file read and still the approved bytes; the link serves only this version of it (its etag)
      const f = await files.get(ref.path);
      if (!f || f.size !== ref.size || !f.etag || (await sha256OfStream(f.body)) !== ref.sha256) throw changed();
      return mediaLink(env as Env, companyId, { path: ref.path, kind: "file", etag: f.etag });
    }
  };
}

/** A company's campaigns paid from the balance that ran in a month (YYYY-MM): launched before its end, not closed before its start. */
async function campaignsInMonth(db: D1Database, companyId: string, period: string): Promise<CampaignRow[]> {
  const [y, m] = period.split("-").map(Number);
  if (!y || !m) return [];
  const start = new Date(Date.UTC(y, m - 1, 1)).toISOString();
  const next = new Date(Date.UTC(y, m, 1)).toISOString();
  const { results } = await db
    .prepare(`SELECT * FROM ad_campaign WHERE company_id = ? AND funding = 'balance' AND launched_at IS NOT NULL AND launched_at < ? AND (closed_at IS NULL OR closed_at >= ?) ORDER BY created_at DESC LIMIT 1000`)
    .bind(companyId, next, start)
    .all<CampaignRow>();
  return results ?? [];
}

/** For the founder's statement (and the networks' rules: Google's monthly
 *  report per account, Meta's spend apart from our fee): per campaign and
 *  per network, the network's cost, our fee, clicks,
 *  impressions, the network's account id; lifetime, or one month (YYYY-MM:
 *  the numbers at its end less those at the month before's). A campaign
 *  whose earlier month has no numbers (from before they were kept) is left
 *  out of a month's report and named, never counted from zero. */
export async function adsReport(env: AdsEnv, companyId: string, id?: string, period?: string, now = Date.now()) {
  const all = id ? [await getCampaign(env.DB, companyId, id)].filter((r): r is CampaignRow => !!r) : period ? await campaignsInMonth(env.DB, companyId, period) : await listCampaigns(env.DB, companyId);
  // A month: only campaigns paid through the ads ledger keep month-end numbers
  const rows = all.filter((r) => r.launched_at && (!period || r.funding === "balance"));
  type Nums = { spent: number; charged: number; impressions: number; clicks: number; conversions: number };
  const live = (r: CampaignRow): Nums => ({ spent: r.spent_micros, charged: r.charged_micros, impressions: r.impressions, clicks: r.clicks, conversions: r.conversions });
  /** The latest month-end row up to (or before) p: its numbers, "unknown" (a row without them), or null (none) */
  const at = async (r: CampaignRow, p: string, upto: boolean): Promise<Nums | "unknown" | null> => {
    const s = await env.DB.prepare(`SELECT spent_micros, charged_micros, impressions, clicks, conversions, has_numbers FROM ad_campaign_period WHERE campaign_id = ? AND period ${upto ? "<=" : "<"} ? ORDER BY period DESC LIMIT 1`)
      .bind(r.id, p)
      .first<{ spent_micros: number; charged_micros: number; impressions: number; clicks: number; conversions: number; has_numbers: number }>();
    if (!s) return null;
    if (!s.has_numbers) return "unknown";
    return { spent: s.spent_micros, charged: s.charged_micros, impressions: s.impressions, clicks: s.clicks, conversions: s.conversions };
  };
  const zero: Nums = { spent: 0, charged: 0, impressions: 0, clicks: 0, conversions: 0 };
  const thisMonth = monthOfIso(nowIso(now))!;
  const nums = new Map<string, Nums>();
  const unknown: string[] = [];
  const pending: string[] = [];
  for (const r of rows) {
    if (!period) {
      nums.set(r.id, live(r));
      continue;
    }
    // A month that hasn't started: nothing; this month: now; a past month: its end (a campaign closed in it: its last numbers)
    if (period > thisMonth) continue;
    // A past month it was last read in, whose month-end numbers aren't written yet (its first read in a later month writes
    // them): named, not zero. First read after that month: it didn't run in it (zero)
    if (period < thisMonth && r.synced_at && monthOfIso(r.synced_at)! <= period && !(await env.DB.prepare(`SELECT 1 AS x FROM ad_campaign_period WHERE campaign_id = ? AND period = ?`).bind(r.id, period).first())) {
      pending.push(r.id);
      continue;
    }
    const end = period === thisMonth ? live(r) : await at(r, period, true);
    const start = await at(r, period, false);
    if (end === "unknown" || start === "unknown") {
      unknown.push(r.id);
      continue;
    }
    const e = end || zero;
    const s = start || zero;
    const d = (k: keyof Nums) => Math.max(0, e[k] - s[k]);
    nums.set(r.id, { spent: d("spent"), charged: d("charged"), impressions: d("impressions"), clicks: d("clicks"), conversions: d("conversions") });
  }
  const used = rows.filter((r) => nums.has(r.id) && (!period || Object.values(nums.get(r.id)!).some((v) => v > 0)));
  const usd = (m: number) => round2(m / MICROS);
  // What was charged; our fee is that less the network's cost
  const net = (r: CampaignRow) => nums.get(r.id)!.charged;
  const fee = (r: CampaignRow) => Math.max(0, net(r) - Math.min(nums.get(r.id)!.spent, net(r)));
  const byNetwork = AD_NETWORKS.map((network) => {
    const list = used.filter((r) => r.network === network);
    if (!list.length) return null;
    const sum = (f: (r: CampaignRow) => number) => list.reduce((s, r) => s + f(r), 0);
    return {
      network,
      label: AD_NETWORK_LABEL[network],
      accounts: [...new Set(list.map((r) => extOf(r).account).filter(Boolean))],
      networkCostUsd: usd(sum((r) => nums.get(r.id)!.spent)),
      feeUsd: usd(sum(fee)),
      chargedExVatUsd: usd(sum(net)),
      impressions: sum((r) => nums.get(r.id)!.impressions),
      clicks: sum((r) => nums.get(r.id)!.clicks),
      conversions: sum((r) => nums.get(r.id)!.conversions),
      campaigns: list.length
    };
  }).filter((x): x is NonNullable<typeof x> => !!x);
  const tot = (k: "networkCostUsd" | "feeUsd" | "chargedExVatUsd" | "impressions" | "clicks" | "conversions") => round2(byNetwork.reduce((s, n) => s + n[k], 0));
  return {
    ...(period ? { period } : {}),
    campaigns: used.map((r) => (period ? { ...campaignView(r), month: { networkCostUsd: usd(nums.get(r.id)!.spent), feeUsd: usd(fee(r)), impressions: nums.get(r.id)!.impressions, clicks: nums.get(r.id)!.clicks } } : campaignView(r))),
    byNetwork,
    totals: { networkCostUsd: tot("networkCostUsd"), feeUsd: tot("feeUsd"), chargedExVatUsd: tot("chargedExVatUsd"), impressions: tot("impressions"), clicks: tot("clicks"), conversions: tot("conversions") },
    ...(unknown.length || pending.length
      ? {
          notInThisMonth: [
            ...(unknown.length ? [`${unknown.join(", ")}: no month-end numbers from before they were kept (see the lifetime report)`] : []),
            ...(pending.length ? [`${pending.join(", ")}: the month-end numbers aren't read yet`] : [])
          ].join("; ")
        }
      : {}),
    ...(pending.length ? { pending } : {}),
    note: `Network cost is what each network charged us for your ads, shown apart from our fee (${ADS_FEE_BPS / 100}%) and per network. Ads add no VAT: where it applies it was paid with the credit. Numbers come from the networks every 15 minutes and can be a few hours behind. A network's account id is given on request (Google's third-party policy: ${GOOGLE_THIRD_PARTY_GUIDE}).`
  };
}

/** Daily in the first days of a month (2-10): last month's report per network to each company that ran ads in it, once.
 *  It waits while a campaign's month-end numbers aren't read yet (until day 10, then they are named). No email or
 *  nothing to report: skipped. A send that fails is tried once more at once (the same key: never twice), then the
 *  admins are told and it isn't sent again by itself (it may have gone out). */
export async function reportMonth(env: AdsEnv, now = Date.now()): Promise<number> {
  const d = new Date(now);
  if (d.getUTCDate() < 2 || d.getUTCDate() > 10 || !env.RESEND_API_KEY) return 0;
  const prev = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT a.company_id FROM ad_campaign a JOIN ad_campaign_period s ON s.campaign_id = a.id
      WHERE s.period = ? AND s.has_numbers = 1 AND (s.spent_micros > 0 OR s.impressions > 0) AND NOT EXISTS (SELECT 1 FROM ad_report r WHERE r.company_id = a.company_id AND r.period = ?) LIMIT 200`
  )
    .bind(prev, prev)
    .all<{ company_id: string }>();
  let n = 0;
  const mark = (companyId: string, status: "sent" | "skipped" | "failed") =>
    env.DB.prepare(`INSERT INTO ad_report (company_id, period, sent_at, status) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(company_id, period) DO UPDATE SET status = ?4, sent_at = ?3`).bind(companyId, prev, nowIso(now), status).run();
  for (const r of results ?? []) {
    const rep = await adsReport(env, r.company_id, undefined, prev, now);
    if (rep.pending?.length && d.getUTCDate() < 10) continue;
    const u = await env.DB.prepare(`SELECT u.email, u.brand, c.name FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(r.company_id).first<{ email: string | null; brand: string | null; name: string }>();
    if (!rep.byNetwork.length || !u?.email) {
      await mark(r.company_id, "skipped");
      continue;
    }
    // Claimed first (one email)
    const claim = await env.DB.prepare(`INSERT OR IGNORE INTO ad_report (company_id, period, sent_at, status) VALUES (?, ?, ?, 'sending')`).bind(r.company_id, prev, nowIso(now)).run();
    if (!claim.meta?.changes) continue;
    const lines = rep.byNetwork.map((x) => `- ${x.label}${x.accounts.length ? ` (account ${x.accounts.join(", ")})` : ""}: network cost ${money(x.networkCostUsd)}, ${x.impressions} impressions, ${x.clicks} clicks; our fee ${money(x.feeUsd)}`);
    const mail = {
      to: u.email,
      subject: `Your ads in ${prev} (${u.name})`,
      text: ["Hi,", "", `Your ads in ${prev}, per network (the network's cost apart from our ${ADS_FEE_BPS / 100}% fee):`, ...lines, "", `Total: ${money(rep.totals.chargedExVatUsd)} from your balance (network cost ${money(rep.totals.networkCostUsd)}, fee ${money(rep.totals.feeUsd)}). Ads add no VAT: where it applies, you paid it when you bought the credit, and that invoice has it.`, ...(rep.notInThisMonth ? ["", `Not in this month's numbers: ${rep.notInThisMonth}.`] : []), "", `How we run Google ads for you as a third party: ${GOOGLE_THIRD_PARTY_GUIDE}. Ask your AI for any network's account id or details.`, "", brandOf(u.brand).name].join("\n"),
      look: { links: [{ url: GOOGLE_THIRD_PARTY_GUIDE, words: "How we run Google ads for you as a third party" }] },
      brand: brandOf(u.brand),
      replyTo: ADS_SELLER.support
    };
    const key = `ads-report-${r.company_id}-${prev}`;
    const sent = (await sendPlatformEmail(env.RESEND_API_KEY, mail, key).catch(() => false)) || (await sendPlatformEmail(env.RESEND_API_KEY, mail, key).catch(() => false));
    await mark(r.company_id, sent ? "sent" : "failed");
    if (!sent) {
      await alertOwner(env, null, `Ads: the monthly report for ${prev} wasn't sent`, `<p>Company ${esc(r.company_id)} (${esc(u.name)}): the email failed twice. It isn't sent again by itself (it may have gone out); send it by hand if it didn't (adsStatus report with month ${esc(prev)}).</p>`);
      continue;
    }
    n++;
  }
  return n;
}

// ---------- Notices (DSA art. 16: ads-notice.ts) ----------

/** Paused for these, a notice leaves the reason as it is (it holds the campaign already, or only support resumes it) */
const NOTICE_KEEPS = new Set([...ADMIN_ONLY_RESUME, "landing", "start", "dispute", "fraud", "suspended", "strikes", "review", "frozen", "kill"]);

/** An upheld notice keeps new campaigns off its page this long (support can still decide otherwise by hand) */
const UPHELD_BLOCKS_MS = 180 * DAY_MS;

/** Every 15 minutes: notices undecided after 24 hours. Confirmed by the notifier: their campaigns paused until a
 *  person decides. Not confirmed (anyone can file one): the admins reminded, once; nothing paused by itself. Child
 *  sexual abuse material: one reminder to the admins every 6 hours for all such notices until each is decided.
 *  Upheld notices whose stops failed: stopped again. */
export async function noticeTick(env: AdsEnv, now = Date.now()): Promise<number> {
  const due = nowIso(now - NOTICE.pauseAfterMs);
  // One map of campaign pages to sites for the whole tick
  const cache: SiteKeyCache = new Map();
  // Only notices with something left to do, each kind in its own queue (one can't hold the other back)
  // Confirmed: those whose pause failed least recently last (one stuck on a network can't hold the others back)
  const { results: confirmed } = await env.DB.prepare(`SELECT * FROM dsa_notice WHERE status = 'open' AND created_at < ? AND confirmed_at IS NOT NULL ORDER BY COALESCE(tried_at, ''), id LIMIT 20`)
    .bind(due)
    .all<NoticeRow>();
  let n = 0;
  for (const notice of confirmed ?? [])
    n += await pauseForNotice(env, notice, now, cache).catch(async (e) => {
      console.error("ads: notice not handled", notice.id, String((e as Error)?.message || e).slice(0, 200));
      await env.DB.prepare(`UPDATE dsa_notice SET tried_at = ? WHERE id = ?`).bind(nowIso(now), notice.id).run().catch(() => null);
      return 0;
    });
  const { results: unconfirmed } = await env.DB.prepare(`SELECT * FROM dsa_notice WHERE status = 'open' AND created_at < ? AND confirmed_at IS NULL AND csam = 0 AND reminded_at IS NULL ORDER BY id LIMIT 20`)
    .bind(due)
    .all<NoticeRow>();
  for (const notice of unconfirmed ?? []) {
    await env.DB.prepare(`UPDATE dsa_notice SET reminded_at = ? WHERE id = ?`).bind(nowIso(now), notice.id).run();
    await alertOwner(env, null, `DSA notice #${notice.id}: undecided after 24 hours`, `<p>Notice #${notice.id} (${esc(notice.kind)}: ${esc(JSON.parse(notice.urls || "[]").join(", "))}) waits for a decision. Its notifier didn't confirm their address, so nothing was paused by itself: decide now (admin notice-decide {id: ${notice.id}, decision: pause | upheld | rejected, note}).</p>`);
  }
  // Child sexual abuse material (often anonymous: no notifier to confirm): one reminder for all of them
  const { results: csam } = await env.DB.prepare(`SELECT id, urls FROM dsa_notice WHERE status IN ('open', 'paused') AND csam = 1 AND created_at < ? ORDER BY id LIMIT 50`).bind(due).all<{ id: number; urls: string }>();
  if (csam?.length && env.ADMIN_EMAILS && env.RESEND_API_KEY)
    await alertOwner(
      env as any,
      "dsa_csam",
      `DSA notices about CSAM undecided: ${csam.length}`,
      `<p>Reports of child sexual abuse material wait for a decision (admin notice-decide); take a page down by hand if it is:</p><ul>${csam.map((c) => `<li>#${c.id}: ${esc(JSON.parse(c.urls || "[]").join(", "))}</li>`).join("")}</ul>`,
      6 * 3600_000
    ).catch(() => false);
  // Paused and still undecided a day later: the admins reminded, once a day for all of them
  const { results: waiting } = await env.DB.prepare(`SELECT id FROM dsa_notice WHERE status = 'paused' AND csam = 0 AND paused_at < ? ORDER BY id LIMIT 50`).bind(nowIso(now - DAY_MS)).all<{ id: number }>();
  if (waiting?.length && env.ADMIN_EMAILS && env.RESEND_API_KEY)
    await alertOwner(env as any, "dsa_paused", `DSA notices paused and undecided: ${waiting.length}`, `<p>These notices paused campaigns more than a day ago and wait for a decision (admin notice-decide): ${waiting.map((w) => `#${w.id}`).join(", ")}.</p>`, DAY_MS).catch(() => false);
  // Upheld, and a campaign it concerns not stopped yet (the network refused, or it was launching)
  const { results: pending } = await env.DB.prepare(`SELECT * FROM dsa_notice WHERE status = 'upheld' AND stop_pending = 1 ORDER BY id LIMIT 20`).all<NoticeRow>();
  for (const notice of pending ?? []) await stopForNotice(env, notice, now, cache).catch((e) => console.error("ads: upheld notice not handled", notice.id, String((e as Error)?.message || e).slice(0, 200)));
  return n;
}

/** Pause the campaigns a notice concerns (keeping a reason that holds them already), recorded with the reason they had;
 *  the notice is paused only when every one of them is (one launching now is tried again next tick), and then the
 *  businesses are told (a statement of reasons). */
async function pauseForNotice(env: AdsEnv, notice: NoticeRow, now: number, cache: SiteKeyCache = new Map()): Promise<number> {
  const matched = await campaignsForKeys(env.DB, noticeKeys(notice), cache, noticeHostsOf(notice), notice.created_at);
  let n = 0;
  let failed = 0;
  const refused: string[] = [];
  for (const m of matched) {
    const row = await getCampaign(env.DB, m.company_id, m.id);
    // Approved, not launched: the launch waits for the decision (noticeOpenFor)
    if (!row || row.status === "approved") continue;
    if (row.status === "launching") {
      failed++;
      continue;
    }
    if (row.status === "paused" && NOTICE_KEEPS.has(row.pause_reason || "")) {
      // Paused already, but not off at the network yet (the tick goes on)
      const why = extOf(row).refused;
      if (why) refused.push(`${row.id} (${why.slice(0, 200)})`), failed++;
      continue;
    }
    if (row.status !== "active" && row.status !== "paused") continue;
    try {
      await env.DB.prepare(`INSERT OR IGNORE INTO dsa_notice_pause (notice_id, campaign_id, prior_reason) VALUES (?, ?, ?)`).bind(notice.id, row.id, row.status === "paused" ? row.pause_reason : null).run();
      const out = await pauseCampaign(env, row, "notice", now);
      if (!out.ok || out.stillOn) throw new Error(out.ok ? out.stillOn : out.error);
      n++;
    } catch (e) {
      failed++;
      refused.push(`${row.id} (${String((e as Error)?.message || e).slice(0, 200)})`);
      console.error("ads: notice pause failed", row.id, String((e as Error)?.message || e).slice(0, 200));
    }
  }
  if (refused.length && env.ADMIN_EMAILS && env.RESEND_API_KEY)
    await alertOwner(env as any, `dsa_pause:${notice.id}`, `DSA notice #${notice.id}: campaigns not paused`, `<p>Notice #${notice.id} should pause these campaigns, but the network refused (tried again every 15 minutes): ${esc(refused.join("; "))}. Pause them at the network by hand if this persists.</p>`, DAY_MS).catch(() => false);
  // A pause the network refused, or a launch in flight: the notice stays open, the tick tries again (after the others)
  if (failed) {
    await env.DB.prepare(`UPDATE dsa_notice SET tried_at = ? WHERE id = ?`).bind(nowIso(now), notice.id).run();
    return n;
  }
  await env.DB.prepare(`UPDATE dsa_notice SET status = 'paused', paused_at = ? WHERE id = ? AND status = 'open'`).bind(nowIso(now), notice.id).run();
  if (matched.length)
    await tellNotice(
      env,
      notice,
      matched.map((m) => m.company_id),
      [`Someone reported the page your ads lead to as illegal (report #${notice.id}). While we look at it, the ads that lead there are paused (EU Digital Services Act, art. 16 and 17).`, `We decide soon and tell you why. ${STOPPING_TEXT}`],
      null,
      "paused"
    );
  return n;
}

/** Stop the campaigns an upheld notice concerns. One that isn't stopped (the network refused, or it is launching) keeps
 *  the notice pending (the tick tries again) and the admins are told once a day. */
async function stopForNotice(env: AdsEnv, notice: NoticeRow, now: number, cache: SiteKeyCache = new Map()): Promise<number> {
  const matched = await campaignsForKeys(env.DB, noticeKeys(notice), cache, noticeHostsOf(notice), notice.created_at);
  let n = 0;
  const failed: string[] = [];
  for (const m of matched) {
    const row = await getCampaign(env.DB, m.company_id, m.id);
    if (!row || row.status === "closed") continue;
    if (row.status === "stopped") {
      // Stopped, but not off at the network yet (the tick goes on)
      if (extOf(row).refused) failed.push(`${row.id} (${extOf(row).refused.slice(0, 200)})`);
      continue;
    }
    if (row.status === "launching") {
      failed.push(`${row.id} (launching)`);
      continue;
    }
    const out = await stopCampaign(env, row, "notice", now).catch((e) => ({ ok: false as const, error: String((e as Error)?.message || e) }));
    if (out.ok && !out.stillOn) n++;
    else if (out.ok) failed.push(`${row.id} (${String(out.stillOn).slice(0, 200)})`);
    else failed.push(`${row.id} (${String(out.error).slice(0, 200)})`);
  }
  await env.DB.prepare(`UPDATE dsa_notice SET stop_pending = ? WHERE id = ?`).bind(failed.length ? 1 : 0, notice.id).run();
  if (failed.length && env.ADMIN_EMAILS && env.RESEND_API_KEY)
    await alertOwner(env as any, `dsa_stop:${notice.id}`, `DSA notice #${notice.id}: campaigns not stopped`, `<p>Notice #${notice.id} was upheld, but these campaigns aren't stopped yet (tried again every 15 minutes): ${esc(failed.join("; "))}. Stop them at the network by hand if this persists.</p>`, DAY_MS).catch(() => false);
  return n;
}

/** A report about the site a campaign leads to (any of its addresses, as they were when it was reported), not `except`:
 *  open and confirmed, or pausing; with upheld: also one upheld in the last 180 days. Meanwhile the campaign doesn't
 *  launch or resume. */
export async function noticeOpenFor(db: D1Database, landingUrl: string, except = 0, upheld = false, now = Date.now(), companyId = ""): Promise<number | null> {
  const key = await siteKeyOfUrl(db, landingUrl);
  const host = noticeHostOf(landingUrl);
  if (!key || !host) return null;
  // Its site as reported, or its very host when the notice named this company (a domain moved to another app since;
  // a host another company took over isn't theirs)
  const r = await db
    .prepare(
      `SELECT n.id FROM dsa_notice n WHERE n.id != ?2
         AND ((n.status = 'open' AND n.confirmed_at IS NOT NULL) OR n.status = 'paused' OR (?4 = 1 AND n.status = 'upheld' AND n.decided_at > ?3))
         AND (EXISTS (SELECT 1 FROM json_each(n.site_keys) k WHERE k.value = ?1) OR (EXISTS (SELECT 1 FROM json_each(n.hosts) h WHERE h.value = ?5) AND EXISTS (SELECT 1 FROM json_each(n.site_keys) c WHERE substr(c.value, 1, length(?6) + 1) = ?6 || ':'))) LIMIT 1`
    )
    .bind(key, except, nowIso(now - UPHELD_BLOCKS_MS), upheld ? 1 : 0, host, companyId)
    .first<{ id: number }>();
  return r ? r.id : null;
}

/** A person's decision on a notice: pause (credible: now, decided later), upheld (the campaigns stop), rejected (they may run
 *  again: the reason they had before comes back, unless another report still holds them). Both sides told. */
export async function decideNotice(env: AdsEnv, id: number, decision: "pause" | "upheld" | "rejected", note: string, actor: string, now = Date.now()): Promise<{ ok: true; campaigns: number } | { ok: false; error: string }> {
  const notice = await env.DB.prepare(`SELECT * FROM dsa_notice WHERE id = ?`).bind(id).first<NoticeRow>();
  if (!notice) return { ok: false, error: "No such notice" };
  if (notice.status === "upheld" || notice.status === "rejected") return { ok: false, error: `Decided already: ${notice.status}` };
  if (decision === "pause") return { ok: true, campaigns: notice.status === "open" ? await pauseForNotice(env, notice, now) : 0 };
  const cache: SiteKeyCache = new Map();
  const matched = await campaignsForKeys(env.DB, noticeKeys(notice), cache, noticeHostsOf(notice), notice.created_at);
  let n = 0;
  // Decided first: another open report is then the only thing that can still hold them
  await env.DB.prepare(`UPDATE dsa_notice SET status = ?, decided_at = ?, decided_by = ?, decision = ? WHERE id = ?`).bind(decision, nowIso(now), actor.slice(0, 100), note.slice(0, 2000) || null, id).run();
  if (decision === "upheld") n = await stopForNotice(env, { ...notice, status: "upheld" }, now);
  else for (const m of matched) {
    const row = await getCampaign(env.DB, m.company_id, m.id);
    if (!row) continue;
    if (row.status === "paused" && row.pause_reason === "notice") {
      // Another report about the same page (confirmed or pausing) still holds it
      if (await noticeOpenFor(env.DB, specOf(row).landingUrl, id, false, now, row.company_id)) continue;
      // The reason it had when this notice paused it (else the earliest notice's that is still on record)
      const prior =
        (await env.DB.prepare(`SELECT prior_reason FROM dsa_notice_pause WHERE campaign_id = ? AND notice_id = ?`).bind(row.id, id).first<{ prior_reason: string | null }>()) ||
        (await env.DB.prepare(`SELECT prior_reason FROM dsa_notice_pause WHERE campaign_id = ? AND prior_reason IS NOT NULL AND prior_reason != 'notice' ORDER BY notice_id LIMIT 1`).bind(row.id).first<{ prior_reason: string | null }>());
      // The founder may resume it (nothing comes back on by itself)
      await setRow(env.DB, row.id, { pause_reason: prior?.prior_reason || "founder" }, ["paused"], now);
      n++;
    }
  }
  const why = note ? ` Why: ${note}` : "";
  await tellNotice(
    env,
    notice,
    matched.map((m) => m.company_id),
    decision === "upheld"
      ? [`We looked at the report about the page your ads lead to (#${notice.id}) and found it well-founded: the ads that lead there are stopped.${why}`, "You can contest this decision by answering this email; an out-of-court dispute body under DSA art. 21 is open to you too."]
      : [`We looked at the report about the page your ads lead to (#${notice.id}) and found no breach.${why}`, "Ads that were paused for it can be resumed (ask your AI)."],
    decision === "upheld"
      ? [`We looked at your report #${notice.id} and agree: the ads that lead to that page are stopped.${why}`]
      : [`We looked at your report #${notice.id} and found no breach of the law or our terms, so the ads keep running.${why}`, "If you disagree, you can answer this email; an out-of-court dispute body under DSA art. 21 is open to you too."],
    "decided"
  );
  return { ok: true, campaigns: n };
}
