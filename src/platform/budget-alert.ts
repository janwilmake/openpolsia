// The text of the budget's card and email to the owner (CompanyDO
// budgetAlert): 80% of the included amount used, or the apps stopped.
// Companies are free: an account gets FREE_ALLOWANCE_USD of usage a month
// for all its companies together, then its wallet pays (pricing.ts). An
// older subscription still has its own included amount per company.
import { FREE_ALLOWANCE_USD } from "./pricing";
import { usageAppLabel, usd, type UsageStatus } from "./usage";

const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
const PAUSED_PAGE = 'visitors see a "paused for this month" page';

export function budgetAlertText(kind: "warn" | "reached", s: UsageStatus): { title: string; line: string; next: string } {
  const resets = day(s.resetsAt);
  const w = s.wallet;
  const top = s.apps[0] ? ` Most of it: ${usageAppLabel(s.apps[0].app)} (${usd(s.apps[0].usd)})${s.topDriver ? `, mainly ${s.topDriver.toLowerCase()}` : ""}.` : "";
  // Counted with Cloudflare's own numbers, which were higher than ours
  // (only while it counts: RECONCILE_ENFORCE)
  const cloud =
    s.cloudCost !== null && s.cost - s.markup > s.ourCost
      ? ` This uses Cloudflare's own measurement of your app databases (through ${day(s.cloudThrough + "T00:00:00Z")}), which came out higher than OpenPolsia's count (${usd(s.ourCost)}).`
      : "";
  const free = `your account's ${usd(FREE_ALLOWANCE_USD)} of free usage a month (all your companies together)`;
  const included = s.allowance ? free : `the ${usd(s.included)} included`;
  // What the founder can do next
  const next = kind === "warn"
    ? `A new month starts on ${resets}. In Claude, ask Open Polsia what costs most (appUsage)${w?.allowed ? ", or add credit (topUpLink, autoRecharge)" : ""}.`
    : !w || s.stop === "paused"
      ? `It starts again on ${resets}. In Claude, ask Open Polsia what costs most (appUsage).`
      : s.stop === "unchecked"
        ? "You don't have to do anything: our team was told and looks into it. Your apps start again once it works."
        : s.stop === "cap"
        ? `It starts again on ${resets}, or sooner with a higher wallet cap for this company (in Claude: setWalletCap; you confirm a raise by a link). Ask Open Polsia what costs most (appUsage).`
        : `It starts again on ${resets}, or as soon as you add credit (in Claude: topUpLink, or autoRecharge). Ask Open Polsia what costs most (appUsage).`;

  if (kind === "warn") {
    const after = !w
      ? `When it is used up they pause until next month: ${PAUSED_PAGE}.`
      : w.allowed
        ? `Above it, your prepaid wallet pays, up to ${usd(w.cap)} a month for this company; without credit they pause: ${PAUSED_PAGE}.`
        : `Above it they pause for now (wallet spending is paused while OpenPolsia checks its usage numbers against Cloudflare's): ${PAUSED_PAGE}.`;
    return s.allowance
      ? { title: "This month's free usage is used up", line: `Your apps cost ${usd(s.cost)} so far this month, and ${free} is used up.${cloud}${top} ${after}`, next }
      : {
          title: `Your apps used ${Math.round((s.cost / Math.max(s.included, 0.01)) * 100)}% of this month's included amount`,
          line: `Your apps cost ${usd(s.cost)} so far this month, of the ${usd(s.included)} included.${cloud}${top} ${after}`,
          next
        };
  }
  const why = {
    included,
    paused: `${included}, and wallet spending is paused for now (OpenPolsia's check of usage against Cloudflare's own numbers isn't running)`,
    empty: `${included}${w && w.used > 0 ? ` and ${usd(w.used)} from your wallet` : ""}, and your wallet has no credit left`,
    cap: `${included} and this company's ${usd(w?.cap ?? 0)} monthly wallet cap`,
    unchecked: `${included}, and your wallet couldn't be charged: a fault on our side`
  }[s.stop || "included"];
  return {
    title: s.stop === "empty" ? "Your apps are paused: your wallet is empty" : s.stop === "cap" ? "Your apps are paused: this company's wallet cap is used" : s.stop === "unchecked" ? "Your apps are paused: a fault on our side" : "Your apps are paused: this month's budget is used",
    line: `Your apps cost ${usd(s.cost)} this month. Used up: ${why}.${cloud}${top} They don't run until then: ${PAUSED_PAGE}, scheduled jobs wait. Your website's pages and files stay online.`,
    next
  };
}
