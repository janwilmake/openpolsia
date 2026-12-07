// Ads' names and numbers, without imports (the confirm link, the approvals
// view and the members' checks read them without pulling in the networks).

/** The card of a campaign the founder approves: only their click on a
 *  confirm link runs it (stripe-approval-link.ts LINK_ONLY_ACTIONS). */
export const ADS_CAMPAIGN_ACTION = "ads_campaign";

/** OUR MARGIN on ad spend, in basis points: 1000 = 10% of what the network
 *  charges, on top of it (research/ads.md "Fee": the same as the sales
 *  fee; Jan decides). Each campaign keeps the fee it was approved with
 *  (ad_campaign.fee_bps). Change it here only. */
export const ADS_FEE_BPS = 1000;

/** Who pays for the ads (DSA Art. 26 "payor"; research/ads.md: we buy the
 *  media in our own name, ask a lawyer). The advertiser ("on whose
 *  behalf") is the founder's business, from the company's identity. */
export const ADS_PAYOR = "Wilmake B.V.";

/** The seller of the ads (research/ads-legal.md): the BV, as on its
 *  business register. vat: empty until known (the line is left out). */
export const ADS_SELLER = {
  name: ADS_PAYOR,
  kvk: "42216559",
  vat: "",
  address: "Herengracht 161, 1015 BJ Amsterdam, Netherlands",
  support: "support@firmkit.cc"
} as const;

/** The ad balance (ads-balance.ts): one top-up (USD), and the most held per
 *  founder account across its companies; refundable this many days after a
 *  top-up (else only when the service ends, when we stop it, or our error). */
export const AD_BALANCE = {
  topUpMinUsd: 10,
  topUpMaxUsd: 2000,
  capPerFounderUsd: 5000,
  refundDays: 14,
  /** Stripe's product tax code for advertising services */
  taxCode: "txcd_10701000"
} as const;

export const ADS = {
  /** A campaign's daily budget at the network (USD) */
  minDailyUsd: 1,
  maxDailyUsd: 200,
  /** A campaign's total cap: the most the wallet pays for it, fee included (USD) */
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

export const AD_NETWORKS = ["google", "meta", "snapchat", "microsoft", "tiktok"] as const;
export type AdNetworkId = (typeof AD_NETWORKS)[number];
export const AD_NETWORK_LABEL: Record<AdNetworkId, string> = {
  google: "Google Ads",
  meta: "Meta (Facebook, Instagram)",
  snapchat: "Snapchat",
  microsoft: "Microsoft Advertising",
  tiktok: "TikTok"
};
