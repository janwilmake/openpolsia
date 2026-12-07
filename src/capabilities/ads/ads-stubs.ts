// NOT AVAILABLE YET: TikTok, behind the same interface so the tools list
// it and say why. Every call refuses.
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

export const tiktokAds = stub("tiktok", "TikTok", "TikTok's review of our developer access is pending.");
