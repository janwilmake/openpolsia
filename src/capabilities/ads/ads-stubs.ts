// NOT AVAILABLE YET: Microsoft Advertising and TikTok, behind the same
// interface so the tools list them and say why. Every call refuses.
// - Microsoft (customer 255200947, account 189418403; a developer token
//   exists): the API's OAuth needs an app in an Azure directory (an Azure
//   subscription), and the Aggregator role for an account per company is at
//   Microsoft's discretion (research/ads.md). Then MSADS_CLIENT_ID and
//   MSADS_REFRESH_TOKEN, and an adapter like ads-google.ts (Search).
// - TikTok: the API for Business developer review is pending; then the
//   Business Center makes an ad account per company (/bc/advertiser/create/)
//   on our prepaid balance.
import type { AdNetwork } from "./ad-network";
import type { AdNetworkId } from "./ads-const";

function stub(id: AdNetworkId, label: string, why: string): AdNetwork {
  const no = async (): Promise<never> => {
    throw new Error(`${label} isn't available yet: ${why}`);
  };
  return { id, label, unavailable: () => `not available yet: ${why}`, notes: () => [], account: no, create: no, setStatus: no, remove: no, stats: no };
}

export const microsoftAds = stub("microsoft", "Microsoft Advertising", "Microsoft's API access is being set up.");
export const tiktokAds = stub("tiktok", "TikTok", "TikTok's review of our developer access is pending.");
