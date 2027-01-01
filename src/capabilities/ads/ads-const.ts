// Ads' names and numbers, with no import but the BV's details (the confirm
// link, the approvals view and the members' checks read them without pulling
// in the networks).
import { BV } from "../../platform/entity";

/** The card of a campaign the founder approves: only their click on a
 *  confirm link runs it (stripe-approval-link.ts LINK_ONLY_ACTIONS). */
export const ADS_CAMPAIGN_ACTION = "ads_campaign";

/** OUR MARGIN on ad spend, in basis points: 1000 = 10% of what the network
 *  charges, on top of it (Firmkit company files: research/ads.md "Fee": the same as the sales
 *  fee; Jan decides). Each campaign keeps the fee it was approved with
 *  (ad_campaign.fee_bps). Change it here only. */
export const ADS_FEE_BPS = 1000;

/** Who pays for the ads (DSA Art. 26 "payor"; Firmkit company files: research/ads.md: we buy the
 *  media in our own name, ask a lawyer). The advertiser ("on whose
 *  behalf") is the founder's business, from the company's identity. */
export const ADS_PAYOR = BV.name;

/** The seller of the ads (Firmkit company files: research/ads-legal.md): the BV, as on its
 *  business register (platform/entity.ts). */
export const ADS_SELLER = {
  name: ADS_PAYOR,
  kvk: BV.kvk,
  vat: BV.vat,
  address: "Herengracht 161, 1015 BJ Amsterdam, Netherlands",
  support: "support@firmkit.ai"
} as const;

/** Ad money (ads-balance.ts), paid from the founder's balance: the most
 *  their campaigns may hold of it together (USD). topUpMinUsd, topUpMaxUsd
 *  and refundDays are only named in the description of the adBalance tool,
 *  which stays as it is while Claude and OpenAI review our tools (20 Dec
 *  2026); they go with that text. */
export const AD_BALANCE = {
  topUpMinUsd: 10,
  topUpMaxUsd: 2000,
  capPerFounderUsd: 5000,
  refundDays: 14
} as const;

export const ADS = {
  /** A campaign's daily budget at the network (USD) */
  minDailyUsd: 1,
  maxDailyUsd: 200,
  /** Up to this daily budget (USD) a campaign lets the network's AI pick the audience by default: Google Performance Max, Meta Advantage+ */
  automatedMaxDailyUsd: 50,
  /** A campaign's total cap: the most the founder's balance pays for it, fee included (USD) */
  minTotalUsd: 10,
  maxTotalUsd: 2000,
  /** Reserved at once for one company's open campaigns, and for every company together (USD) */
  companyOpenUsd: 2000,
  platformOpenUsd: 25000,
  /** Campaigns a company may have open (launched, not closed), and drafts */
  maxOpen: 5,
  maxDrafts: 20,
  /** Launches per company and UTC day; new ad accounts at all networks a day */
  launchesPerDay: 10,
  accountsPerDay: 10,
  /** Credit added this recently doesn't pay for ads going live (fraud: cleared funds) */
  holdDays: 3,
  /** An approval not launched within this many hours is proposed again */
  approvalHours: 24,
  /** A running campaign whose numbers couldn't be read for this long is paused (its spend can't be checked) */
  staleHours: 2,
  /** After a stop, the networks' numbers settle this long before the rest of the reservation goes back */
  settleDays: 3,
  /** Stopped at the cap this many hours of the daily budget early (the networks report late) */
  capMarginHours: 6,
  /** Campaigns read per 15-minute tick */
  perTick: 200
} as const;

/** Limits that rise with history (Firmkit company files: research/ads-legal.md "Fraud rules"), in
 *  euros, on top of ADS (in dollars, whichever is lower): the most a
 *  company's running campaigns may spend a day together, and the most open
 *  (reserved, not used) for a founder across their companies. Tier 0: not
 *  verified, or held for a person's review (a dispute, a fraud warning, a
 *  network's suspension, 2 rejected ads in 7 days), or banned: nothing. Tier
 *  1: ID verified and the sanctions lists clear. Tiers 2 and 3: days since
 *  the ID check, network spend settled (a closed campaign or a closed month), no dispute ever
 *  and no rejected ad in the last 30 days. */
export const AD_TIERS = [
  { tier: 0, dailyEur: 0, openEur: 0, days: 0, settledEur: 0 },
  { tier: 1, dailyEur: 20, openEur: 200, days: 0, settledEur: 0 },
  { tier: 2, dailyEur: 75, openEur: 750, days: 30, settledEur: 150 },
  { tier: 3, dailyEur: 200, openEur: 2000, days: 90, settledEur: 1000 }
] as const;

/** What ads may use of a founder's balance per 120 days, by history: a card
 *  may have paid it, and a card payment can be charged back that long while
 *  the ads already ran. */
export const AD_CARD_CAP = [
  { eur: 50, days: 0, settledEur: 0 },
  { eur: 250, days: 60, settledEur: 0 },
  { eur: 1000, days: 120, settledEur: 500 }
] as const;
export const AD_CARD_WINDOW_DAYS = 120;
/** The same for our own company's ads (ADS_SHARED_ACCOUNT_COMPANY), instead
 *  of AD_CARD_CAP: a fixed ceiling, the 10% fee included (USD). Here the
 *  card that could be charged back is our own. */
export const AD_OWN_CAP = { usd: 200, days: 30 } as const;

/** Automatic stops: a running campaign that spent more than this times its
 *  daily budget since the UTC day began is paused; this many rejected ads
 *  in AD_STRIKE_DAYS stop every campaign of the founder. */
export const AD_OVERSPEND_X = 1.5;
export const AD_STRIKES = 2;
export const AD_STRIKE_DAYS = 7;

export const AD_NETWORKS = ["google", "meta", "snapchat", "microsoft", "tiktok"] as const;
export type AdNetworkId = (typeof AD_NETWORKS)[number];
export const AD_NETWORK_LABEL: Record<AdNetworkId, string> = {
  google: "Google Ads",
  meta: "Meta (Facebook, Instagram)",
  snapchat: "Snapchat",
  microsoft: "Microsoft Advertising",
  tiktok: "TikTok"
};
